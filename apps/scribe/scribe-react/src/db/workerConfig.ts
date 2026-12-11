/**
 * Contract between the app (main thread) and its Tributary worker.
 * Kept free of imports so both sides can share it cheaply.
 */

/** Passed to the worker when a tab connects. Must be structured-cloneable. */
export interface ScribeWorkerConfig {
  apiUrl: string
  apiKey?: string
  /** Supabase access token for writes, if signed in. */
  accessToken?: string
  /**
   * 32-byte nacl.secretbox key. When present the local database is encrypted
   * at rest; when absent it is stored in plain IndexedDB.
   */
  encryptionKey?: Uint8Array
}
