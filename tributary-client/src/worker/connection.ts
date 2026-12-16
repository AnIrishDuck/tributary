/**
 * TributaryConnection — everything an application may do with a Tributary
 * host, and the only way application code reaches one.
 *
 * A tab gets one from connectTributaryWorker(); a companion running beside
 * the host gets one in-process. Both are the same interface, so application
 * code does not care which side of a thread (or process) boundary it runs on.
 */
import type { TributaryClientApi } from '../api.js';
import type { SyncAttachState } from './protocol.js';

/** Control over the host's background sync. */
export interface SyncControl {
  /**
   * Ask for background sync and describe this client. Call again whenever the
   * description changes (visibility, focused stream). Sync runs while at least
   * one client is attached.
   */
  attach(state: SyncAttachState): Promise<void>;
  /** This client no longer needs background sync. */
  detach(): Promise<void>;
  /** Run a sync pass now instead of waiting for the next scheduled one. */
  wake(): Promise<void>;
}

export interface TributaryConnection {
  readonly client: TributaryClientApi;
  readonly sync: SyncControl;
  /** Replace the token the host sends with authenticated server requests. */
  setAuthToken(token: string | undefined): Promise<void>;
  /**
   * Subscribe to a host event (`sync.status`, `sync.progress`,
   * `auth.refreshNeeded`) or to one another client published. For sticky
   * events the latest value is delivered immediately.
   */
  on<T = unknown>(name: string, listener: (payload: T) => void): () => void;
  /**
   * Send an event to every client of this database. A sticky event is
   * remembered (latest payload per name) for clients that connect later, until
   * the host changes hands.
   */
  publish(name: string, payload: unknown, options?: { sticky?: boolean }): Promise<void>;
}
