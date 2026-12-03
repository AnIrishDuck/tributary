/**
 * Storage worker: owns the IndexedDB connection for the local database and
 * serves page reads/writes to the PGlite worker over a SharedArrayBuffer.
 * Encryption at rest happens here, so plaintext pages never reach IndexedDB.
 *
 * Created by the page when its PGlite worker becomes leader (see
 * openInWorker in persistence.ts):
 *   -> { sab, options: { dbName, encryptionKey? } }
 *   <- { type: 'ready' } | { type: 'error', name, message }
 */
import { serveStorage } from 'tributary-client/storageBackend'
import type { StorageOptions } from 'tributary-client/storageBackend'

self.onmessage = async (event: MessageEvent<{ sab: SharedArrayBuffer; options: StorageOptions }>) => {
  try {
    await serveStorage(event.data.sab, event.data.options)
    self.postMessage({ type: 'ready' })
  } catch (err) {
    const error = err as Error
    self.postMessage({ type: 'error', name: error?.name ?? 'Error', message: error?.message ?? String(err) })
  }
}
