/**
 * TributaryHost — the leader-side half of worker mode.
 *
 * Owns the real PGlite database and TributaryClient and executes every API
 * call a tab makes. Because the client, its streams, their crypto and their
 * sync all live here, a tab's main thread never runs a query, never decrypts a
 * blob and never replays a sync batch.
 */
import type { PGliteInterface } from '@electric-sql/pglite';
import type { Server } from '../server.js';
import { TributaryClient } from '../tributaryClient.js';
import { TributaryLocal } from '../tributaryLocal.js';
import type { TributaryStream, SyncStatus } from '../tributaryStream.js';
import { LeaderChangedError, toWireError, type StreamDescriptor, type WireSyncStatus } from './protocol.js';

/** Handed to the application's `setup` hook so it can run its own code next to the database. */
export interface HostContext {
  client: TributaryClient;
  db: PGliteInterface;
  server: Server;
  /** Register an application RPC. `clientId` identifies the calling tab. */
  handle(method: string, fn: (clientId: string, ...args: any[]) => unknown): void;
  /**
   * Send an event to every tab. Sticky events are remembered (latest payload
   * per name) and replayed to tabs that connect later.
   */
  emit(name: string, payload: unknown, options?: { sticky?: boolean }): void;
  /** Called when a tab disappears (closed, crashed, navigated away). */
  onClientGone(fn: (clientId: string) => void): void;
}

export interface HostOptions {
  db: PGliteInterface;
  server: Server;
  /** Delivers an event to all tabs. */
  emit: (name: string, payload: unknown, sticky: boolean, seq: number) => void;
  /**
   * Application hook, run once when this host starts (i.e. when this worker
   * becomes leader). May return a teardown function.
   */
  setup?: (ctx: HostContext) => Promise<void | (() => void | Promise<void>)> | void | (() => void | Promise<void>);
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
  private goneListeners: Array<(clientId: string) => void> = [];
  private txs = new Map<string, { owner: string; queue: OpQueue }>();
  private nextTx = 1;
  /**
   * Makes transaction ids unique across hosts, so an id issued by a previous
   * leader can never address a transaction opened on this one.
   */
  private hostId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  private teardown: (() => void | Promise<void>) | null = null;
  private closed = false;

  private constructor(options: HostOptions) {
    this.db = options.db;
    this.server = options.server;
    this.emitToTabs = options.emit;
    this.client = new TributaryClient({ server: options.server, db: options.db });
    this.registerCore();
  }

  static async create(options: HostOptions): Promise<TributaryHost> {
    const host = new TributaryHost(options);
    if (options.setup) {
      const teardown = await options.setup(host.context());
      if (typeof teardown === 'function') host.teardown = teardown;
    }
    return host;
  }

  private context(): HostContext {
    return {
      client: this.client,
      db: this.db,
      server: this.server,
      handle: (method, fn) => {
        if (this.methods.has(method)) throw new Error(`TributaryHost: method "${method}" is already registered`);
        this.methods.set(method, fn);
      },
      emit: (name, payload, options) => this.emit(name, payload, options),
      onClientGone: (fn) => this.goneListeners.push(fn),
    };
  }

  emit(name: string, payload: unknown, options?: { sticky?: boolean }): void {
    const seq = ++this.eventSeq;
    if (options?.sticky) this.sticky.set(name, { payload, seq });
    this.emitToTabs(name, payload, !!options?.sticky, seq);
  }

  /** Execute one API call on behalf of a tab. */
  async handle(clientId: string, method: string, args: unknown[]): Promise<unknown> {
    const fn = this.methods.get(method);
    if (!fn) throw new Error(`TributaryHost: unknown method "${method}"`);
    return await fn(clientId, ...args);
  }

  /** A tab went away: roll back anything it left open and tell the app. */
  dropClient(clientId: string): void {
    for (const tx of this.txs.values()) {
      if (tx.owner === clientId) tx.queue.push({ kind: 'end', how: 'rollback', reply: () => {} });
    }
    for (const fn of this.goneListeners) {
      try {
        fn(clientId);
      } catch {
        // A misbehaving listener must not affect other tabs.
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const tx of this.txs.values()) tx.queue.push({ kind: 'end', how: 'rollback', reply: () => {} });
    if (this.teardown) await this.teardown();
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
