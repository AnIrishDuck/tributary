/**
 * Tab-side proxies for a Tributary client that lives in a worker.
 *
 * RemoteTributaryClient / RemoteTributaryStream / RemoteTributaryLocal
 * implement the same interfaces as the in-process classes, so application code
 * written against TributaryClientApi works with either. Each method is one
 * message to the worker and one back.
 */
import type {
  QueryResults, TributaryBlobApi, TributaryClientApi, TributaryLocalApi, TributaryStreamApi,
} from '../api.js';
import type { ObjectBlobMetadata } from '../server.js';
import type { StreamStorageEstimate } from '../storage.js';
import { SyncRequiredError, type SyncError, type SyncStatus } from '../tributaryStream.js';
import {
  LeaderChangedError, ShutdownError, ShutdownIncompleteError, UpgradeRequiredError,
  type CloseReason, type PortLike, type PortMessage, type PortRequest, type StreamDescriptor, type SyncAttachState, type Versions, type WireError,
  type WireSyncStatus,
} from './protocol.js';
import type { SyncControl, TributaryConnection } from './connection.js';

function reviveError(wire: WireError): Error {
  let error: Error;
  if (wire.name === 'SyncRequiredError') {
    error = new SyncRequiredError(0, 0);
    error.message = wire.message;
  } else if (wire.name === 'LeaderChangedError') {
    error = new LeaderChangedError();
  } else if (wire.name === 'UpgradeRequiredError') {
    error = new UpgradeRequiredError();
  } else if (wire.name === 'ShutdownError') {
    error = new ShutdownError();
    error.message = wire.message;
  } else if (wire.name === 'ShutdownIncompleteError') {
    error = new ShutdownIncompleteError(wire.code === 'destroy-failed' ? 'destroy-failed' : 'timeout');
    error.message = wire.message;
  } else {
    error = new Error(wire.message);
    error.name = wire.name;
  }
  if (wire.code !== undefined) (error as Error & { code?: string }).code = wire.code;
  return error;
}

function reviveStatus(wire: WireSyncStatus): SyncStatus {
  return {
    currentIndex: wire.currentIndex,
    finalIndex: wire.finalIndex,
    complete: () => wire.complete,
    error: wire.error ? reviveError(wire.error) : undefined,
  };
}

/** Values that cannot be structured-cloned (functions, DOM nodes…) are dropped. */
function cloneable(value: unknown): unknown {
  try {
    structuredClone(value);
    return value;
  } catch {
    return undefined;
  }
}

type Call = (method: string, ...args: unknown[]) => Promise<any>;

/** How many times a call or transaction is re-issued across leader changes before giving up. */
const MAX_LEADER_RETRIES = 3;

/** Same rule TributaryStream uses to decide a statement is not a write. */
function isReadQuery(sql: unknown): boolean {
  if (typeof sql !== 'string') return false;
  const trimmed = sql.trim().toLowerCase();
  return trimmed.startsWith('select') || trimmed.startsWith('explain') || trimmed.startsWith('show');
}

/** Calls with the same outcome however many times they run. */
const IDEMPOTENT_METHODS = new Set([
  'events.snapshot',
  // These set state rather than change it: sending one twice is harmless.
  'sync.attach', 'sync.detach', 'sync.wake', 'auth.setToken',
  'client.addWriteKey', 'client.get', 'client.getLocal', 'client.getWriteKey', 'client.list',
  'client.setHomeStream', 'client.getHomeStream', 'client.sync', 'client.getErrors',
  'stream.sync', 'stream.estimateStorage', 'stream.getErrors',
  'blob.download', 'blob.getMetadata',
  // Opening a transaction changes nothing by itself.
  'stream.txBegin', 'local.txBegin',
]);

/**
 * Whether a call that was in flight when the leader went away can simply be
 * sent again to the new leader. Writes are excluded: the old leader may or may
 * not have applied them, and only the caller knows if repeating is safe.
 */
function isSafeToResend(method: string, args: unknown[]): boolean {
  if (IDEMPOTENT_METHODS.has(method)) return true;
  if (method === 'stream.query') return isReadQuery(args[2]);
  if (method === 'local.query') return isReadQuery(args[1]);
  return false;
}

/**
 * Drive an interactive transaction from the tab.
 *
 * If the leader goes away before the commit is sent, the transaction died
 * with it and nothing was applied, so it is started again on the new leader
 * and the callback re-run from the top — callbacks must therefore be safe to
 * run more than once. If the leader goes away while the commit itself is in
 * flight the outcome is unknown and LeaderChangedError is thrown.
 */
async function runTransaction<T>(
  call: Call,
  begin: () => Promise<string>,
  callback: (tx: any) => Promise<T>,
): Promise<{ result: T; lastBlobIndex: number | null }> {
  for (let attempt = 0; ; attempt++) {
    const txId = await begin();
    let lost = false;
    const guarded = (method: string, sql: string, params?: any[]) =>
      call(method, txId, sql, params).catch((e) => {
        if (e instanceof LeaderChangedError) lost = true;
        throw e;
      });
    const tx = {
      query: (sql: string, params?: any[]) => guarded('tx.query', sql, params),
      exec: (sql: string, params?: any[]) => guarded('tx.exec', sql, params),
    };

    let result: T;
    try {
      result = await callback(tx);
    } catch (e) {
      if (lost && attempt < MAX_LEADER_RETRIES) continue;
      // Best effort: if the leader is gone the transaction died with it.
      if (!lost) await call('tx.end', txId, 'rollback').catch(() => {});
      throw e;
    }
    // The callback swallowed the failure, but the transaction is gone all the same.
    if (lost) {
      if (attempt < MAX_LEADER_RETRIES) continue;
      throw new LeaderChangedError();
    }
    const end = await call('tx.end', txId, 'commit', cloneable(result));
    return { result, lastBlobIndex: end.lastBlobIndex };
  }
}

export class RemoteTributaryLocal implements TributaryLocalApi {
  readonly defaultMigrationsTable = 'local_migrations';
  readonly lastBlobIndex: null = null;

  constructor(private call: Call, private rawSchemaName: string) {}

  getSchemaName(): string {
    return this.rawSchemaName;
  }

  getFullTable(table: string): string {
    return `"${this.rawSchemaName}"."${table}"`;
  }

  query(sql: string, params?: any[]): Promise<QueryResults> {
    return this.call('local.query', this.rawSchemaName, sql, params);
  }

  async exec(sql: string, params?: any[]): Promise<void> {
    await this.call('local.exec', this.rawSchemaName, sql, params);
  }

  async transaction<T>(callback: (tx: any) => Promise<T>): Promise<T> {
    const begin = () => this.call('local.txBegin', this.rawSchemaName);
    return (await runTransaction(this.call, begin, callback)).result;
  }
}

class RemoteTributaryBlob implements TributaryBlobApi {
  constructor(private call: Call, private appId: string, private id: string) {}

  upload(data: Uint8Array, domain?: string): Promise<string> {
    return this.call('blob.upload', this.appId, this.id, data, domain);
  }

  download(rootHash: string): Promise<Uint8Array> {
    return this.call('blob.download', this.appId, this.id, rootHash);
  }

  getMetadata(rootHash: string): Promise<ObjectBlobMetadata | null> {
    return this.call('blob.getMetadata', this.appId, this.id, rootHash);
  }
}

export class RemoteTributaryStream implements TributaryStreamApi {
  readonly defaultMigrationsTable = 'migrations';
  private appId: string;
  private id: string;
  private schemaName: string;
  private rawSchemaName: string;
  private blobIndex: number | null;

  constructor(private call: Call, descriptor: StreamDescriptor) {
    this.appId = descriptor.appId;
    this.id = descriptor.id;
    this.schemaName = descriptor.schemaName;
    this.rawSchemaName = descriptor.rawSchemaName;
    this.blobIndex = descriptor.lastBlobIndex;
  }

  /** Last value reported by the worker; refreshed by every stream call. */
  get lastBlobIndex(): number | null {
    return this.blobIndex;
  }

  /** @internal Refresh cached state from a fresh descriptor. */
  update(descriptor: StreamDescriptor): void {
    this.blobIndex = descriptor.lastBlobIndex;
  }

  private async streamCall<T>(method: string, ...args: unknown[]): Promise<T> {
    const reply = await this.call(method, this.appId, this.id, ...args);
    this.blobIndex = reply.lastBlobIndex;
    return reply.value as T;
  }

  getId(): string {
    return this.id;
  }

  getSchemaName(): string {
    return this.schemaName;
  }

  getFullTable(table: string): string {
    return `"${this.rawSchemaName}"."${table}"`;
  }

  estimateStorage(): Promise<StreamStorageEstimate> {
    return this.streamCall('stream.estimateStorage');
  }

  local(): TributaryLocalApi {
    return new RemoteTributaryLocal(this.call, this.rawSchemaName);
  }

  blob(): TributaryBlobApi {
    return new RemoteTributaryBlob(this.call, this.appId, this.id);
  }

  query(sql: string, params?: any[]): Promise<QueryResults> {
    return this.streamCall('stream.query', sql, params);
  }

  async exec(sql: string, params?: any[]): Promise<void> {
    await this.streamCall('stream.exec', sql, params);
  }

  async transaction<T>(callback: (tx: any) => Promise<T>): Promise<T> {
    const begin = () => this.call('stream.txBegin', this.appId, this.id);
    const { result, lastBlobIndex } = await runTransaction(this.call, begin, callback);
    this.blobIndex = lastBlobIndex;
    return result;
  }

  /** Runs entirely in the worker: fetch, decrypt and replay never touch this thread. */
  async sync(max: number): Promise<SyncStatus> {
    return reviveStatus(await this.streamCall<WireSyncStatus>('stream.sync', max));
  }

  getErrors(): Promise<SyncError[]> {
    return this.streamCall('stream.getErrors');
  }

  async clearErrors(): Promise<void> {
    await this.streamCall('stream.clearErrors');
  }
}

export class RemoteTributaryClient implements TributaryClientApi {
  private streams = new Map<string, RemoteTributaryStream>();

  constructor(private call: Call) {}

  private adopt(descriptor: StreamDescriptor): RemoteTributaryStream {
    const key = `${descriptor.appId}\u0000${descriptor.id}`;
    let stream = this.streams.get(key);
    if (stream) {
      stream.update(descriptor);
    } else {
      stream = new RemoteTributaryStream(this.call, descriptor);
      this.streams.set(key, stream);
    }
    return stream;
  }

  async addWriteKey(appId: string, key: string | Uint8Array): Promise<TributaryStreamApi> {
    return this.adopt(await this.call('client.addWriteKey', appId, key));
  }

  getWriteKey(id: string): Promise<string | null> {
    return this.call('client.getWriteKey', id);
  }

  list(): Promise<string[]> {
    return this.call('client.list');
  }

  async get(appId: string, id: string): Promise<TributaryStreamApi | undefined> {
    const descriptor: StreamDescriptor | null = await this.call('client.get', appId, id);
    return descriptor ? this.adopt(descriptor) : undefined;
  }

  async getLocal(appId: string, id: string): Promise<TributaryLocalApi | undefined> {
    const found: { rawSchemaName: string } | null = await this.call('client.getLocal', appId, id);
    return found ? new RemoteTributaryLocal(this.call, found.rawSchemaName) : undefined;
  }

  async setHomeStream(streamId: string): Promise<void> {
    await this.call('client.setHomeStream', streamId);
  }

  getHomeStream(): Promise<string | null> {
    return this.call('client.getHomeStream');
  }

  async sync(max?: number): Promise<Map<string, SyncStatus>> {
    const entries: Array<[string, WireSyncStatus]> = await this.call('client.sync', max);
    return new Map(entries.map(([id, status]) => [id, reviveStatus(status)]));
  }

  getErrors(): Promise<SyncError[]> {
    return this.call('client.getErrors');
  }

  async clearErrors(): Promise<void> {
    await this.call('client.clearErrors');
  }
}

export interface LeaderInfo {
  /** Node id of the worker that now owns the database. */
  id: string;
  /** True when this tab's own worker is the leader. */
  self: boolean;
}

/**
 * A tab's connection to its Tributary worker. Create one with
 * connectTributaryWorker().
 */
export class RemoteTributary implements TributaryConnection {
  readonly client: RemoteTributaryClient;
  readonly sync: SyncControl;
  /** What this tab last asked of background sync; a new leader has to be told again. */
  private syncState: SyncAttachState | null = null;
  private authToken: { value: string | undefined } | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<(payload: any) => void>>();
  private lastSticky = new Map<string, unknown>();
  private stickySeq = new Map<string, number>();
  private leaderListeners = new Set<(info: LeaderInfo) => void>();
  private currentLeader: LeaderInfo | null = null;
  private upgradeListeners = new Set<(required: Versions) => void>();
  private upgrade: Versions | null = null;
  private closed = false;
  private closedPromise: Promise<void> | null = null;
  private resolveClosed: (() => void) | null = null;
  /** Set when the worker stopped without this tab asking it to. */
  private shutDownFor: Exclude<CloseReason, 'closed'> | null = null;
  private closedListeners = new Set<(reason: Exclude<CloseReason, 'closed'>) => void>();

  constructor(private port: PortLike) {
    this.client = new RemoteTributaryClient((method, ...args) => this.call(method, ...args));
    this.sync = {
      attach: async (state) => {
        this.syncState = { appId: state.appId, hidden: !!state.hidden, focus: state.focus ?? null };
        await this.call('sync.attach', this.syncState);
      },
      detach: async () => {
        this.syncState = null;
        await this.call('sync.detach');
      },
      wake: async () => {
        await this.call('sync.wake');
      },
    };
    port.addEventListener('message', (ev) => this.onMessage(ev.data as PortMessage));
  }

  /** The current leader, or null until one has been elected. */
  get leader(): LeaderInfo | null {
    return this.currentLeader;
  }

  private onMessage(msg: PortMessage): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.k === 'res') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.ok) pending.resolve(msg.value);
      else pending.reject(reviveError(msg.error));
    } else if (msg.k === 'event') {
      this.deliver(msg.name, msg.payload, msg.sticky, msg.seq);
    } else if (msg.k === 'upgrade') {
      if (this.upgrade) return;
      this.upgrade = { protocol: msg.protocol, app: msg.app };
      for (const fn of this.upgradeListeners) fn(this.upgrade);
    } else if (msg.k === 'closed') {
      if (this.closed) {
        this.resolveClosed?.();
        return;
      }
      // Not our doing: the session was ended from another tab.
      const reason = msg.reason === 'destroy-failed' ? 'destroy-failed' : 'shutdown';
      this.closed = true;
      this.shutDownFor = reason;
      this.closedPromise = Promise.resolve();
      const error = new ShutdownError(reason);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      for (const fn of this.closedListeners) fn(reason);
    } else if (msg.k === 'leader') {
      const replaced = this.currentLeader !== null && this.currentLeader.id !== msg.id;
      this.currentLeader = { id: msg.id, self: msg.self };
      this.stickySeq.clear(); // sequence numbers are per leader
      for (const fn of this.leaderListeners) fn(this.currentLeader);
      // The host keeps per-client state in memory, so a new one starts blank.
      // (Calls made before the first leader existed were queued, not lost.)
      if (replaced && this.authToken) this.call('auth.setToken', this.authToken.value).catch(() => {});
      if (replaced && this.syncState) this.call('sync.attach', this.syncState).catch(() => {});
      // A new leader starts with its own state; pick up what it remembers.
      this.call('events.snapshot').then(
        (snapshot: Record<string, { payload: unknown; seq: number }>) => {
          for (const [name, entry] of Object.entries(snapshot)) this.deliver(name, entry.payload, true, entry.seq);
        },
        () => {},
      );
    }
  }

  private deliver(name: string, payload: unknown, sticky: boolean, seq: number): void {
    if (sticky) {
      // The catch-up snapshot and the live stream can overlap; keep only news.
      if ((this.stickySeq.get(name) ?? 0) >= seq) return;
      this.stickySeq.set(name, seq);
      this.lastSticky.set(name, payload);
    }
    for (const fn of this.listeners.get(name) ?? []) fn(payload);
  }

  /**
   * Invoke a host protocol method directly. Application code should not need
   * this: everything in the protocol is reachable through `client`, `sync`,
   * `setAuthToken()`, `on()` and `publish()`.
   *
   * If the leader goes away mid-call, reads and other idempotent calls are
   * transparently re-sent to the new leader. Writes reject with
   * LeaderChangedError, since only the caller knows whether repeating them is
   * safe. UpgradeRequiredError is never retried: it cannot succeed until the
   * tab reloads.
   */
  async call(method: string, ...args: unknown[]): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.send(method, args);
      } catch (e) {
        const resend = e instanceof LeaderChangedError && attempt < MAX_LEADER_RETRIES && isSafeToResend(method, args);
        if (!resend) throw e;
      }
    }
  }

  private send(method: string, args: unknown[]): Promise<any> {
    if (this.shutDownFor) return Promise.reject(new ShutdownError(this.shutDownFor));
    if (this.closed) return Promise.reject(new Error('Tributary worker connection is closed'));
    if (this.upgrade) return Promise.reject(new UpgradeRequiredError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.port.postMessage({ k: 'req', id, method, args } satisfies PortRequest);
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  /**
   * Remember `token` and hand it to the host, now and again whenever another
   * tab's worker takes over as leader.
   */
  async setAuthToken(token: string | undefined): Promise<void> {
    this.authToken = { value: token };
    await this.call('auth.setToken', token);
  }

  async publish(name: string, payload: unknown, options?: { sticky?: boolean }): Promise<void> {
    await this.call('events.publish', name, payload, !!options?.sticky);
  }

  /**
   * Subscribe to a host event or one another client published. For sticky
   * events the latest value already seen is delivered immediately.
   */
  on<T = unknown>(name: string, listener: (payload: T) => void): () => void {
    let set = this.listeners.get(name);
    if (!set) this.listeners.set(name, (set = new Set()));
    set.add(listener);
    if (this.lastSticky.has(name)) listener(this.lastSticky.get(name) as T);
    return () => set!.delete(listener);
  }

  /**
   * Called whenever a (new) leader takes over, and immediately if one is
   * already known. Use it to re-send per-tab state the leader needs, such as
   * an auth token.
   */
  onLeaderChange(listener: (info: LeaderInfo) => void): () => void {
    this.leaderListeners.add(listener);
    if (this.currentLeader) listener(this.currentLeader);
    return () => this.leaderListeners.delete(listener);
  }

  /**
   * The versions this tab must reach, once its worker has retired because
   * newer code is using the database; null until then.
   */
  get upgradeRequired(): Versions | null {
    return this.upgrade;
  }

  /**
   * Called once when this tab's worker retires because a newer build of the
   * application is using the database — immediately if it already has. From
   * then on every call rejects with UpgradeRequiredError and nothing will
   * work until the tab is reloaded into the newer build.
   */
  onUpgradeRequired(listener: (required: Versions) => void): () => void {
    this.upgradeListeners.add(listener);
    if (this.upgrade) listener(this.upgrade);
    return () => this.upgradeListeners.delete(listener);
  }

  /**
   * Called once if this tab's worker stops without this tab having asked:
   * another tab called shutdownAll() or destroy() (`shutdown`), or a pending
   * deletion of the local data could not be carried out (`destroy-failed`).
   * Called immediately if that has already happened. From then on every call
   * rejects with ShutdownError; terminate the Worker and reload the tab.
   */
  onClosed(listener: (reason: Exclude<CloseReason, 'closed'>) => void): () => void {
    this.closedListeners.add(listener);
    if (this.shutDownFor) listener(this.shutDownFor);
    return () => this.closedListeners.delete(listener);
  }

  /**
   * End the session for every tab on this database, this one included — for
   * signing out. Every tab's worker closes; the others learn of it through
   * onClosed(). Resolves once the database is known to be closed everywhere,
   * and no worker that was running can open it again. The data is kept.
   *
   * Rejects with ShutdownIncompleteError if that could not be confirmed
   * within `timeoutMs` (default 10 s), which means another tab is not
   * responding. Either way this connection is closed afterwards; terminate
   * the Worker.
   */
  shutdownAll(options: { timeoutMs?: number } = {}): Promise<void> {
    return this.end(false, options.timeoutMs);
  }

  /**
   * shutdownAll(), and delete the local data: the worker's `destroy` option
   * runs once the database is closed everywhere. Resolves only when the data
   * is gone.
   *
   * Rejects with ShutdownIncompleteError if it is not. The deletion then
   * stays pending, and is carried out before the database can next be opened
   * by anyone, so the data is never used again in the meantime.
   */
  destroy(options: { timeoutMs?: number } = {}): Promise<void> {
    return this.end(true, options.timeoutMs);
  }

  private async end(destroy: boolean, timeoutMs: number | undefined): Promise<void> {
    if (this.shutDownFor) throw new ShutdownError(this.shutDownFor);
    if (this.closed) throw new Error('Tributary worker connection is closed');
    this.closed = true;
    const closed = (this.closedPromise = new Promise<void>((resolve) => (this.resolveClosed = resolve)));
    const error = new Error('Tributary worker connection is closed');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    const id = this.nextId++;
    const answered = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.port.postMessage({ k: 'end', id, destroy, timeoutMs } satisfies PortRequest);
    try {
      await answered;
    } finally {
      // The worker closes whatever the answer was.
      await closed;
    }
  }

  /**
   * Shut the worker down cleanly. Resolves once it has closed the database
   * (if it was the leader) and released its locks; the caller can then
   * terminate the Worker. Another tab's worker takes over leadership.
   */
  close(): Promise<void> {
    if (this.closed) return this.closedPromise ?? Promise.resolve();
    this.closed = true;
    this.closedPromise = new Promise<void>((resolve) => (this.resolveClosed = resolve));
    this.port.postMessage({ k: 'close' } satisfies PortRequest);
    const error = new Error('Tributary worker connection is closed');
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    return this.closedPromise;
  }
}

/**
 * Connect this tab to a worker running serveTributaryWorker().
 *
 *   const remote = connectTributaryWorker(new Worker(url, { type: 'module' }), { name, config })
 *   const stream = await remote.client.get('scribe', id)
 *
 * @param name   Identifies the database. Tabs that pass the same name share one
 *               database, owned by whichever tab's worker is currently leader.
 * @param config Opaque, structured-cloneable settings handed to the worker's
 *               `create` callback (storage key, API URL…). Every tab must be
 *               able to supply it, since any tab's worker may become leader.
 */
export function connectTributaryWorker(port: PortLike, init: { name: string; config?: unknown }): RemoteTributary {
  const remote = new RemoteTributary(port);
  port.postMessage({ k: 'init', name: init.name, config: init.config } satisfies PortRequest);
  return remote;
}
