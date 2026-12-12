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
  | { k: 'closed' };

/** Node ↔ node, over the shared BroadcastChannel. */
export type BusMessage =
  | { k: 'hello'; from: string }
  | { k: 'leader'; id: string }
  | { k: 'req'; from: string; to: string; id: number; method: string; args: unknown[] }
  | { k: 'res'; to: string; id: number; ok: true; value: unknown }
  | { k: 'res'; to: string; id: number; ok: false; error: WireError }
  | { k: 'event'; name: string; payload: unknown; sticky: boolean; seq: number };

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
