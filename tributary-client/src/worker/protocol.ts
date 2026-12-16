/**
 * Wire protocol for running Tributary in a Web Worker.
 *
 * The protocol is fixed and application-agnostic: a host only ever executes
 * the Tributary API (client, stream, local, blob, transactions), background
 * sync, auth-token updates and a small event bus. Applications never put code
 * into the host, so the same protocol can be served by something that cannot
 * run their code at all, such as a native app on the far side of a bridge.
 *
 * Topology: every tab starts one dedicated worker (a "node"). Nodes elect a
 * single leader with a Web Lock; only the leader opens the database and runs
 * the TributaryClient. A tab always talks to its own node over `postMessage`;
 * follower nodes relay requests to the leader over a BroadcastChannel.
 *
 * Every public API call is exactly one request/response pair — never one per
 * wire-protocol message — which is what keeps worker mode fast.
 */

/**
 * ── Versions ─────────────────────────────────────────────────────────────
 *
 * After a deploy a user can have an old tab and a new tab open at once, and
 * the oldest tab usually holds the leader lock. Two integers decide who may
 * share a database:
 *
 * - the **protocol version** (PROTOCOL_VERSION below), owned by
 *   tributary-client. It covers this wire format, Tributary's own schema and
 *   PGlite's on-disk format;
 * - the **app compatibility version**, supplied by the application (default
 *   0) and bumped only when old application code can no longer safely share
 *   the database or the event bus with new application code.
 *
 * A node is *behind* a peer, or behind the database, if it is lower on
 * either number. A node that learns it is behind retires: it never leads,
 * and it tells its tab that an upgrade is required.
 *
 * ── Frozen core ──────────────────────────────────────────────────────────
 *
 * Old code must always be able to read the following, so they can NEVER
 * change, whatever PROTOCOL_VERSION becomes:
 *
 * - every bus message is an object with a numeric `v`: the sender's protocol
 *   version;
 * - the `hello` and `leader` kinds (`k`), and on both the numeric `app`: the
 *   sender's app compatibility version;
 * - the port message `{ k: 'upgrade', protocol, app }`;
 * - the lock names and the bus channel name (the functions at the bottom of
 *   this file);
 * - where the database keeps its version mark: table
 *   `tributary_worker.version_mark`, columns `protocol` and `app` (host.ts).
 *
 * Everything else may change with a bump of PROTOCOL_VERSION. A receiver must
 * not interpret a message whose `v` is higher than its own, beyond those
 * version fields.
 */
export const PROTOCOL_VERSION = 1;

export interface Versions {
  protocol: number;
  app: number;
}

/** True when `mine` is lower than `theirs` on either number. */
export function isBehind(mine: Versions, theirs: Versions): boolean {
  return mine.protocol < theirs.protocol || mine.app < theirs.app;
}

export function sameVersions(a: Versions, b: Versions): boolean {
  return a.protocol === b.protocol && a.app === b.app;
}

/** The higher of each number. */
export function maxVersions(a: Versions, b: Versions): Versions {
  return { protocol: Math.max(a.protocol, b.protocol), app: Math.max(a.app, b.app) };
}

/** Structured-clone-safe description of an error. */
export interface WireError {
  name: string;
  message: string;
  code?: string;
}

/** Tab → its own node. */
export type PortRequest =
  | { k: 'init'; name: string; config: unknown }
  | { k: 'req'; id: number; method: string; args: unknown[] }
  | { k: 'close' };

/** Node → its own tab. */
export type PortMessage =
  | { k: 'res'; id: number; ok: true; value: unknown }
  | { k: 'res'; id: number; ok: false; error: WireError }
  | { k: 'event'; name: string; payload: unknown; sticky: boolean; seq: number }
  | { k: 'leader'; id: string; self: boolean }
  /** Frozen. This node has retired: newer code is using the database. Carries the versions needed. */
  | { k: 'upgrade'; protocol: number; app: number }
  | { k: 'closed' };

/**
 * Node ↔ node, over the shared BroadcastChannel. `v` is the sender's protocol
 * version, on every message; `app` its app compatibility version.
 */
export type BusMessage =
  | { k: 'hello'; v: number; app: number; from: string }
  | { k: 'leader'; v: number; app: number; id: string }
  | { k: 'req'; v: number; from: string; to: string; id: number; method: string; args: unknown[] }
  | { k: 'res'; v: number; to: string; id: number; ok: true; value: unknown }
  | { k: 'res'; v: number; to: string; id: number; ok: false; error: WireError }
  /** `from` is the leader that emitted it; followers drop events from anyone else. */
  | { k: 'event'; v: number; from: string; name: string; payload: unknown; sticky: boolean; seq: number };

/** Minimal message endpoint: satisfied by Worker, DedicatedWorkerGlobalScope, MessagePort. */
export interface PortLike {
  postMessage(message: any): void;
  addEventListener(type: 'message', listener: (ev: { data: any }) => void): void;
}

/** Minimal BroadcastChannel. */
export interface ChannelLike extends PortLike {
  close(): void;
}

/** Minimal `navigator.locks`. The lock is held until the callback's promise settles. */
export interface LockManagerLike {
  request(name: string, callback: () => Promise<unknown>): Promise<unknown>;
}

/** Sync status as it crosses the thread boundary (functions cannot be cloned). */
export interface WireSyncStatus {
  currentIndex: number;
  finalIndex: number;
  complete: boolean;
  error?: WireError;
}

/** What one client (a tab, usually) tells the host about how it wants background sync to run. */
export interface SyncAttachState {
  /** Application id the client's streams were opened with (see TributaryClient.get). */
  appId: string;
  /** The client is not visible to the user. Sync slows down only when every attached client is hidden. */
  hidden?: boolean;
  /**
   * Stream to keep most current: it is synced on every pass, and the others
   * take their turns only while it is caught up. Null treats all alike.
   */
  focus?: string | null;
}

/** Background sync position of one stream. */
export interface StreamSyncState {
  currentIndex: number;
  finalIndex: number;
  /** The stream has replayed everything the server had when it was last asked. */
  complete: boolean;
  hasError: boolean;
  /** Epoch milliseconds of the last pass that found the stream complete. */
  lastSyncedAt: number | null;
}

/** Payload of the sticky `sync.status` event. */
export interface SyncState {
  streams: Record<string, StreamSyncState>;
}

/** Payload of the `sync.progress` event: a stream was seen for the first time or moved. */
export interface SyncProgress extends StreamSyncState {
  appId: string;
  streamId: string;
}

/** Sticky event: the latest SyncState. */
export const SYNC_STATUS_EVENT = 'sync.status';
/** Event: a SyncProgress for the stream that just advanced. */
export const SYNC_PROGRESS_EVENT = 'sync.progress';
/** Event: the server rejected the write token; a client should answer with a fresh one. */
export const AUTH_REFRESH_EVENT = 'auth.refreshNeeded';

/** Event names only the host itself may emit. */
export function isReservedEvent(name: string): boolean {
  return name.startsWith('sync.') || name.startsWith('auth.') || name.startsWith('events.');
}

/** What a tab needs to know to build a stream proxy. */
export interface StreamDescriptor {
  appId: string;
  id: string;
  /** Quoted schema name, as returned by TributaryStream.getSchemaName(). */
  schemaName: string;
  /** Unquoted schema name, used for local access and getFullTable(). */
  rawSchemaName: string;
  lastBlobIndex: number | null;
}

/** Raised on a tab when the leader went away while a call was in flight. */
export class LeaderChangedError extends Error {
  constructor() {
    super('Tributary worker leader changed; the pending operation is in an indeterminate state');
    this.name = 'LeaderChangedError';
  }
}

/**
 * Raised on a tab whose worker has retired because newer code is using the
 * database. Nothing was executed and nothing will be until the tab reloads
 * into the newer build; retrying cannot help.
 */
export class UpgradeRequiredError extends Error {
  constructor() {
    super('A newer version of this application is using the database; reload to upgrade');
    this.name = 'UpgradeRequiredError';
  }
}

/** Thrown by TributaryHost.create(): the database was last opened by newer code than this. */
export class DatabaseAheadError extends Error {
  constructor(readonly mark: Versions) {
    super(`The database was opened by a newer version (protocol ${mark.protocol}, app ${mark.app})`);
    this.name = 'DatabaseAheadError';
  }
}

export function toWireError(e: unknown): WireError {
  const err = e as { name?: string; message?: string; code?: unknown };
  return {
    name: typeof err?.name === 'string' ? err.name : 'Error',
    message: typeof err?.message === 'string' ? err.message : String(e),
    code: typeof err?.code === 'string' ? err.code : undefined,
  };
}

export const leaderLockName = (name: string) => `tributary-leader:${name}`;
export const nodeLockName = (name: string, nodeId: string) => `tributary-node:${name}:${nodeId}`;
export const busChannelName = (name: string) => `tributary-bus:${name}`;
