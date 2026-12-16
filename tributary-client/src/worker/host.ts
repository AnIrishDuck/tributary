/**
 * TributaryHost — the leader-side half of worker mode.
 *
 * Owns the real PGlite database and TributaryClient and executes every API
 * call a client makes. Because the client, its streams, their crypto and
 * their sync all live here, a tab's main thread never runs a query, never
 * decrypts a blob and never replays a sync batch.
 *
 * The host is application-agnostic. It serves a fixed set of methods and runs
 * no application code; applications reach it only through a
 * TributaryConnection.
 */
import type { PGliteInterface } from '@electric-sql/pglite';
import type { Server } from '../server.js';
import { TributaryClient } from '../tributaryClient.js';
import { TributaryLocal } from '../tributaryLocal.js';
import type { TributaryStream, SyncStatus } from '../tributaryStream.js';
import type { TributaryConnection } from './connection.js';
import {
  AUTH_REFRESH_EVENT, DatabaseAheadError, LeaderChangedError, PROTOCOL_VERSION, isBehind, isReservedEvent, toWireError,
  type StreamDescriptor, type SyncAttachState, type Versions, type WireSyncStatus,
} from './protocol.js';
import { SyncScheduler, type SyncTuning } from './sync.js';

export interface HostOptions {
  db: PGliteInterface;
  server: Server;
  /** Delivers an event to all tabs. */
  emit: (name: string, payload: unknown, sticky: boolean, seq: number) => void;
  /** This build's versions. Defaults to the current protocol and app version 0. */
  versions?: Versions;
  /** Pacing of background sync. */
  sync?: SyncTuning;
  /** How long to wait for a client to answer `auth.refreshNeeded`. Default 15 000 ms. */
  authRefreshTimeoutMs?: number;
}

/** The auth surface of a server that supports per-user write tokens (TributaryServer does). */
interface TokenServer {
  setWriteAuthToken(token: string | undefined): void;
  setAuthTokenRefresher?(refresher: () => Promise<string | undefined>): void;
}

/**
 * The version mark: the highest versions that have ever opened this database.
 * Its location and columns are part of the frozen core (see protocol.ts).
 *
 * It lives in Tributary's own `tributary` schema, beside the tables
 * TributaryClient keeps there. No stream schema can take that name: a stream
 * schema is always `<appId>_<schemaId>`. Always address the mark by its
 * qualified name.
 */
const MARK_TABLE = 'tributary.version_mark';

/** Read the mark without changing anything. Null for a database no host has opened. */
export async function readVersionMark(db: PGliteInterface): Promise<Versions | null> {
  const exists = await db.query<{ t: string | null }>(`SELECT to_regclass('${MARK_TABLE}')::text AS t`);
  if (!exists.rows[0]?.t) return null;
  const mark = await db.query<Versions>(`SELECT protocol, app FROM ${MARK_TABLE}`);
  return mark.rows[0] ? { protocol: Number(mark.rows[0].protocol), app: Number(mark.rows[0].app) } : null;
}

async function raiseVersionMark(db: PGliteInterface, versions: Versions): Promise<void> {
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS tributary;
    CREATE TABLE IF NOT EXISTS ${MARK_TABLE} (
      only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
      protocol INTEGER NOT NULL,
      app INTEGER NOT NULL
    );
  `);
  await db.query(
    `INSERT INTO ${MARK_TABLE} (protocol, app) VALUES ($1, $2)
     ON CONFLICT (only_row) DO UPDATE SET
       protocol = GREATEST(${MARK_TABLE}.protocol, EXCLUDED.protocol),
       app = GREATEST(${MARK_TABLE}.app, EXCLUDED.app)`,
    [versions.protocol, versions.app],
  );
}

function tokenServer(server: Server): TokenServer | null {
  const candidate = server as unknown as Partial<TokenServer>;
  return typeof candidate.setWriteAuthToken === 'function' ? (candidate as TokenServer) : null;
}

type Reply = (value: unknown, error?: unknown) => void;
type TxOp =
  | { kind: 'query'; sql: string; params?: any[]; reply: Reply }
  | { kind: 'exec'; sql: string; params?: any[]; reply: Reply }
  | { kind: 'end'; how: 'commit' | 'rollback'; result?: unknown; reply: Reply };

/** Single-consumer async queue feeding an open transaction callback. */
class OpQueue {
  private items: TxOp[] = [];
  private waiter: ((op: TxOp) => void) | null = null;
  push(op: TxOp): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(op);
    } else {
      this.items.push(op);
    }
  }
  next(): Promise<TxOp> {
    const item = this.items.shift();
    if (item) return Promise.resolve(item);
    return new Promise((resolve) => (this.waiter = resolve));
  }
}

const ROLLBACK = Symbol('tributary-host-rollback');

function wireStatus(status: SyncStatus): WireSyncStatus {
  return {
    currentIndex: status.currentIndex,
    finalIndex: status.finalIndex,
    complete: status.complete(),
    error: status.error ? toWireError(status.error) : undefined,
  };
}

function unquote(schemaName: string): string {
  return schemaName.replace(/^"|"$/g, '');
}

export class TributaryHost {
  private client: TributaryClient;
  private db: PGliteInterface;
  private server: Server;
  private emitToTabs: (name: string, payload: unknown, sticky: boolean, seq: number) => void;
  private methods = new Map<string, (clientId: string, ...args: any[]) => unknown>();
  private sticky = new Map<string, { payload: unknown; seq: number }>();
  /** Orders events so a tab can discard a snapshot entry older than what it already saw. */
  private eventSeq = 0;
  /** Subscribers that live in this thread (see connect()). */
  private localListeners = new Map<string, Set<(payload: any) => void>>();
  private scheduler: SyncScheduler;
  private tokenWaiters: Array<(token: string | undefined) => void> = [];
  private closeListeners: Array<() => void | Promise<void>> = [];
  private nextLocalClient = 1;
  private txs = new Map<string, { owner: string; queue: OpQueue }>();
  private nextTx = 1;
  /**
   * Makes transaction ids unique across hosts, so an id issued by a previous
   * leader can never address a transaction opened on this one.
   */
  private hostId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  private closed = false;

  private constructor(options: HostOptions) {
    this.db = options.db;
    this.server = options.server;
    this.emitToTabs = options.emit;
    this.client = new TributaryClient({ server: options.server, db: options.db });
    this.scheduler = new SyncScheduler({
      ...options.sync,
      client: this.client,
      emit: (name, payload, o) => this.emit(name, payload, o),
    });
    // Tokens are minted wherever the user is signed in, which is never here.
    // On a rejected token ask the clients for a new one and wait for it.
    const timeout = options.authRefreshTimeoutMs ?? 15_000;
    tokenServer(options.server)?.setAuthTokenRefresher?.(() => new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.tokenWaiters = this.tokenWaiters.filter((w) => w !== waiter);
        resolve(undefined);
      }, timeout);
      const waiter = (token: string | undefined) => {
        clearTimeout(timer);
        resolve(token);
      };
      this.tokenWaiters.push(waiter);
      this.emit(AUTH_REFRESH_EVENT, null);
    }));
    this.registerCore();
  }

  /**
   * Open the database for serving.
   *
   * Before anything else touches it, the database's version mark is compared
   * with this build. If newer code has opened the database, this build may
   * not understand what it now holds: the database is closed again untouched
   * and DatabaseAheadError is thrown. Otherwise the mark is raised to this
   * build's versions. This check needs no messages, so it holds even when no
   * newer tab is alive to object.
   */
  static async create(options: HostOptions): Promise<TributaryHost> {
    const versions = options.versions ?? { protocol: PROTOCOL_VERSION, app: 0 };
    const mark = await readVersionMark(options.db);
    if (mark && isBehind(versions, mark)) {
      await options.db.close();
      throw new DatabaseAheadError(mark);
    }
    await raiseVersionMark(options.db, versions);
    return new TributaryHost(options);
  }

  private emit(name: string, payload: unknown, options?: { sticky?: boolean }): void {
    if (this.closed) return;
    const seq = ++this.eventSeq;
    if (options?.sticky) this.sticky.set(name, { payload, seq });
    this.emitToTabs(name, payload, !!options?.sticky, seq);
    for (const fn of this.localListeners.get(name) ?? []) {
      try {
        fn(payload);
      } catch {
        // A misbehaving listener must not affect the host or other clients.
      }
    }
  }

  /** Execute one API call on behalf of a client. */
  async handle(clientId: string, method: string, args: unknown[]): Promise<unknown> {
    const fn = this.methods.get(method);
    if (!fn) throw new Error(`TributaryHost: unknown method "${method}"`);
    return await fn(clientId, ...args);
  }

  /**
   * A connection for code running in the host's own thread. It is the same
   * interface a tab gets, minus the message hop.
   */
  connect(): TributaryConnection {
    const clientId = `local-${this.hostId}-${this.nextLocalClient++}`;
    const call = (method: string, ...args: unknown[]) => this.handle(clientId, method, args) as Promise<any>;
    return {
      client: this.client,
      sync: {
        attach: (state) => call('sync.attach', state),
        detach: () => call('sync.detach'),
        wake: () => call('sync.wake'),
      },
      setAuthToken: (token) => call('auth.setToken', token),
      publish: (name, payload, options) => call('events.publish', name, payload, !!options?.sticky),
      on: (name, listener) => {
        let set = this.localListeners.get(name);
        if (!set) this.localListeners.set(name, (set = new Set()));
        set.add(listener);
        const remembered = this.sticky.get(name);
        if (remembered) listener(remembered.payload as any);
        return () => set!.delete(listener);
      },
    };
  }

  /** Run `fn` when the host shuts down, before the database is closed. */
  onClose(fn: () => void | Promise<void>): void {
    this.closeListeners.push(fn);
  }

  /** A client went away: roll back anything it left open and stop syncing on its behalf. */
  dropClient(clientId: string): void {
    for (const tx of this.txs.values()) {
      if (tx.owner === clientId) tx.queue.push({ kind: 'end', how: 'rollback', reply: () => {} });
    }
    this.scheduler.detach(clientId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.scheduler.close();
    for (const fn of this.closeListeners) {
      try {
        await fn();
      } catch {
        // Shutting down regardless.
      }
    }
    this.closed = true;
    for (const waiter of this.tokenWaiters) waiter(undefined);
    for (const tx of this.txs.values()) tx.queue.push({ kind: 'end', how: 'rollback', reply: () => {} });
    await this.db.close();
  }

  // ── Core API ────────────────────────────────────────────────────────────

  private async stream(appId: string, id: string): Promise<TributaryStream> {
    const stream = await this.client.get(appId, id);
    if (!stream) throw new Error(`TributaryHost: stream ${id} not found`);
    return stream;
  }

  private describe(appId: string, stream: TributaryStream): StreamDescriptor {
    return {
      appId,
      id: stream.getId(),
      schemaName: stream.getSchemaName(),
      rawSchemaName: unquote(stream.getSchemaName()),
      lastBlobIndex: stream.lastBlobIndex,
    };
  }

  private registerCore(): void {
    const on = (method: string, fn: (clientId: string, ...args: any[]) => unknown) => this.methods.set(method, fn);
    /** Stream calls report lastBlobIndex so the tab-side getter stays current. */
    const onStream = (method: string, fn: (stream: TributaryStream, ...args: any[]) => unknown) =>
      on(method, async (_c, appId: string, id: string, ...args: any[]) => {
        const stream = await this.stream(appId, id);
        const value = await fn(stream, ...args);
        return { value, lastBlobIndex: stream.lastBlobIndex };
      });

    on('events.snapshot', () => Object.fromEntries(this.sticky));
    on('events.publish', (_c, name: string, payload: unknown, sticky?: boolean) => {
      if (typeof name !== 'string' || name === '' || isReservedEvent(name)) {
        throw new Error(`TributaryHost: "${name}" is not an event name a client may publish`);
      }
      this.emit(name, payload, { sticky: !!sticky });
    });

    on('sync.attach', (clientId, state: SyncAttachState) => {
      if (!state || typeof state.appId !== 'string') throw new Error('TributaryHost: sync.attach needs an appId');
      this.scheduler.attach(clientId, state);
    });
    on('sync.detach', (clientId) => this.scheduler.detach(clientId));
    on('sync.wake', () => this.scheduler.wake());

    on('auth.setToken', (_c, token: string | undefined) => {
      const server = tokenServer(this.server);
      if (!server) throw new Error('TributaryHost: this server does not take a write token');
      server.setWriteAuthToken(token ?? undefined);
      const waiters = this.tokenWaiters;
      this.tokenWaiters = [];
      for (const waiter of waiters) waiter(token ?? undefined);
    });

    on('client.addWriteKey', async (_c, appId: string, key: string | Uint8Array) =>
      this.describe(appId, await this.client.addWriteKey(appId, key)));
    on('client.get', async (_c, appId: string, id: string) => {
      const stream = await this.client.get(appId, id);
      return stream ? this.describe(appId, stream) : null;
    });
    on('client.getLocal', async (_c, appId: string, id: string) => {
      const local = await this.client.getLocal(appId, id);
      return local ? { rawSchemaName: local.getSchemaName() } : null;
    });
    on('client.getWriteKey', (_c, id: string) => this.client.getWriteKey(id));
    on('client.list', () => this.client.list());
    on('client.setHomeStream', (_c, id: string) => this.client.setHomeStream(id));
    on('client.getHomeStream', () => this.client.getHomeStream());
    on('client.sync', async (_c, max?: number) =>
      [...(await this.client.sync(max))].map(([id, status]) => [id, wireStatus(status)] as const));
    on('client.getErrors', () => this.client.getErrors());
    on('client.clearErrors', () => this.client.clearErrors());

    onStream('stream.query', (s, sql: string, params?: any[]) => s.query(sql, params));
    onStream('stream.exec', (s, sql: string, params?: any[]) => s.exec(sql, params));
    onStream('stream.sync', async (s, max: number) => wireStatus(await s.sync(max)));
    onStream('stream.estimateStorage', (s) => s.estimateStorage());
    onStream('stream.getErrors', (s) => s.getErrors());
    onStream('stream.clearErrors', (s) => s.clearErrors());

    on('blob.upload', async (_c, appId: string, id: string, data: Uint8Array, domain?: string) =>
      (await this.stream(appId, id)).blob().upload(data, domain));
    on('blob.download', async (_c, appId: string, id: string, rootHash: string) =>
      (await this.stream(appId, id)).blob().download(rootHash));
    on('blob.getMetadata', async (_c, appId: string, id: string, rootHash: string) =>
      (await this.stream(appId, id)).blob().getMetadata(rootHash));

    const local = (rawSchemaName: string) => new TributaryLocal(this.db, rawSchemaName);
    on('local.query', (_c, schema: string, sql: string, params?: any[]) => local(schema).query(sql, params));
    on('local.exec', (_c, schema: string, sql: string, params?: any[]) => local(schema).exec(sql, params));

    on('stream.txBegin', async (clientId, appId: string, id: string) => {
      const stream = await this.stream(appId, id);
      return this.beginTx(clientId, (cb) => stream.transaction(cb), () => stream.lastBlobIndex);
    });
    on('local.txBegin', (clientId, schema: string) =>
      this.beginTx(
        clientId,
        // TributaryLocal hands out the raw PGlite transaction, whose exec()
        // takes no parameters; give it the same shape a stream transaction has.
        (cb) => local(schema).transaction((tx) => cb({
          query: (sql: string, params?: any[]) => tx.query(sql, params),
          exec: (sql: string, params?: any[]) => (params && params.length > 0 ? tx.query(sql, params) : tx.exec(sql)),
        })),
        () => null,
      ));
    on('tx.query', (clientId, txId: string, sql: string, params?: any[]) =>
      this.txOp(clientId, txId, (reply) => ({ kind: 'query', sql, params, reply })));
    on('tx.exec', (clientId, txId: string, sql: string, params?: any[]) =>
      this.txOp(clientId, txId, (reply) => ({ kind: 'exec', sql, params, reply })));
    on('tx.end', (clientId, txId: string, how: 'commit' | 'rollback', result?: unknown) =>
      this.txOp(clientId, txId, (reply) => ({ kind: 'end', how, result, reply })));
  }

  // ── Interactive transactions ────────────────────────────────────────────
  //
  // The tab drives the transaction one statement at a time (it may branch on
  // results), so the real transaction callback here parks on a queue and
  // executes operations as they arrive. Resolves with the transaction id once
  // the database transaction has actually started.

  private beginTx(
    owner: string,
    run: (callback: (tx: any) => Promise<unknown>) => Promise<unknown>,
    lastBlobIndex: () => number | null,
  ): Promise<string> {
    return new Promise<string>((resolveBegin, rejectBegin) => {
      const txId = `${this.hostId}:${this.nextTx++}`;
      const queue = new OpQueue();
      let endReply: Reply | null = null;
      this.txs.set(txId, { owner, queue });

      run(async (tx) => {
        resolveBegin(txId);
        for (;;) {
          const op = await queue.next();
          if (op.kind === 'end') {
            endReply = op.reply;
            if (op.how === 'rollback') throw ROLLBACK;
            return op.result;
          }
          try {
            op.reply(op.kind === 'query' ? await tx.query(op.sql, op.params) : await tx.exec(op.sql, op.params));
          } catch (e) {
            // Report the failure but keep the transaction open: the caller
            // decides whether to recover (e.g. ROLLBACK TO SAVEPOINT) or abort.
            op.reply(undefined, e);
          }
        }
      }).then(
        () => {
          this.txs.delete(txId);
          endReply?.({ lastBlobIndex: lastBlobIndex() });
        },
        (e) => {
          this.txs.delete(txId);
          if (e === ROLLBACK) endReply?.({ lastBlobIndex: lastBlobIndex() });
          else if (endReply) endReply(undefined, e);
          else rejectBegin(e);
        },
      );
    });
  }

  private txOp(clientId: string, txId: string, make: (reply: Reply) => TxOp): Promise<unknown> {
    // An id minted by a previous leader: that transaction died with it. The
    // tab may not have heard about the hand-over yet, so say so explicitly.
    if (!String(txId).startsWith(`${this.hostId}:`)) return Promise.reject(new LeaderChangedError());
    const tx = this.txs.get(txId);
    if (!tx || tx.owner !== clientId) return Promise.reject(new Error(`TributaryHost: transaction ${txId} is not open`));
    return new Promise((resolve, reject) => {
      tx.queue.push(make((value, error) => (error !== undefined ? reject(error) : resolve(value))));
    });
  }
}
