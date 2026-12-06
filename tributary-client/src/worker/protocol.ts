/**
 * Wire protocol for running Tributary in a Web Worker.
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
