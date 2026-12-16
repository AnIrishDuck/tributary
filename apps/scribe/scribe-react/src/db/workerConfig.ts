/**
 * Contract between the app (main thread) and its Tributary worker.
 * Kept free of imports so both sides can share it cheaply.
 */

/**
 * Scribe's app compatibility version, recorded in the local database by every
 * build that opens it. A build with a lower number is refused by a database
 * that a higher one has opened, and its tabs reload into the newer build.
 *
 * Bump it only when older Scribe code can no longer safely share the local
 * database or the worker's events with newer code: a local-table change old
 * code would corrupt or misread, or an event whose payload changed meaning.
 * Never lower it: a device that has run a build with a higher number refuses
 * every build below it (see "Versions and upgrades" in tributary-client's
 * README).
 */
export const SCRIBE_APP_VERSION = 0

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
