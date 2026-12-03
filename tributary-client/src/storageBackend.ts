/**
 * IndexedDB storage for a PGlite data directory, optionally encrypted.
 *
 * This module deliberately does not import PGlite, so it can be bundled
 * into a small dedicated storage worker (import it as
 * `tributary-client/storageBackend`). See tomefsStorage.ts for the overview.
 */
import { IdbBackend, SabWorker } from 'tomefs'
import type { StorageBackend } from 'tomefs'
import { EncryptedStorageBackend } from './encryptedStorageBackend.js'

/** Prefix of the IndexedDB databases created by this module. */
export const STORAGE_DB_PREFIX = 'tributary-tomefs:'

/** Name of the IndexedDB database that holds the logical database `dbName`. */
export function storageDatabaseName(dbName: string): string {
  return `${STORAGE_DB_PREFIX}${dbName}`
}

/** Size of the SharedArrayBuffer used by the worker-mode storage bridge. */
export const STORAGE_BRIDGE_BYTES = 12 + 4 * 1024 * 1024

export interface StorageOptions {
  /** Logical database name. Stored in IndexedDB as storageDatabaseName(dbName). */
  dbName: string
  /**
   * 32-byte nacl.secretbox key (see deriveStorageKey). When given, every
   * page is encrypted before it reaches IndexedDB.
   */
  encryptionKey?: Uint8Array
}

/** An opened storage backend and the handle needed to release it. */
export interface OpenedStorage {
  backend: StorageBackend
  /** Close the IndexedDB connection. Required before the database can be deleted. */
  close(): void
}

/**
 * Open (creating if needed) the IndexedDB storage for a database.
 *
 * Throws StorageKeyError if the storage exists and `encryptionKey` does not
 * match it, or if an encryption key is given for unencrypted storage.
 */
export async function openStorage(options: StorageOptions): Promise<OpenedStorage> {
  const idb = new IdbBackend({ dbName: storageDatabaseName(options.dbName) })
  try {
    const backend = options.encryptionKey
      ? await EncryptedStorageBackend.open(idb, options.encryptionKey)
      : idb
    return { backend, close: () => idb.close() }
  } catch (err) {
    idb.close()
    throw err
  }
}

/**
 * Worker mode, storage-worker side: open storage and serve it over `sab`.
 *
 * Resolves once storage is open and the key verified, i.e. when the PGlite
 * worker may start issuing requests. The returned `stop` ends the service
 * loop and closes IndexedDB.
 *
 * Typical storage worker:
 *
 *   self.onmessage = async (e) => {
 *     try {
 *       await serveStorage(e.data.sab, e.data.options)
 *       self.postMessage({ type: 'ready' })
 *     } catch (err) {
 *       self.postMessage({ type: 'error', name: err.name, message: err.message })
 *     }
 *   }
 */
export async function serveStorage(
  sab: SharedArrayBuffer,
  options: StorageOptions
): Promise<{ stop(): void }> {
  const storage = await openStorage(options)
  const worker = new SabWorker(sab, storage.backend)
  // start() resolves only when stop() is called; a failure here would mean
  // the bridge itself broke, which the client side sees as a timeout.
  void worker.start()
  return {
    stop() {
      worker.stop()
      storage.close()
    },
  }
}
