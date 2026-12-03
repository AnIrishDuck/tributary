/**
 * PGlite worker: runs Postgres off the main thread on tomefs.
 *
 * tomefs keeps only a bounded page cache in memory and fetches the rest
 * from IndexedDB on demand. Postgres needs those reads to be synchronous,
 * so they go through a SharedArrayBuffer bridge to a second worker
 * (storage-worker.ts) that performs the asynchronous IndexedDB calls.
 *
 * PGliteWorker elects one tab as leader; only the leader's worker runs
 * init(), so there is exactly one Postgres instance per database no matter
 * how many tabs are open.
 *
 * The storage worker is created by the page, not here: this worker asks
 * for it once it becomes leader (see openInWorker in persistence.ts). That
 * avoids nested workers, keeps follower tabs from holding IndexedDB open,
 * and means the encryption key never enters this worker.
 *
 *   -> page   { type: 'scribe-db-need-storage', sab }
 *   <- page   { type: 'scribe-db-storage-ready' }
 *           | { type: 'scribe-db-storage-error', name, message }
 *   -> page   { type: 'scribe-db-init-error', name, message }   (on failure)
 */
import { PGlite } from '@electric-sql/pglite'
import { worker } from '@electric-sql/pglite/worker'
import { createSabPGliteFs, crashSafeStartParams } from 'tributary-client/tomefsStorage'
import { STORAGE_BRIDGE_BYTES } from 'tributary-client/storageBackend'
import type { WorkerStorageMeta } from './persistence'

function requestStorage(sab: SharedArrayBuffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'scribe-db-storage-ready') {
        self.removeEventListener('message', onMessage)
        resolve()
      } else if (event.data?.type === 'scribe-db-storage-error') {
        self.removeEventListener('message', onMessage)
        const error = new Error(event.data.message)
        error.name = event.data.name
        reject(error)
      }
    }
    self.addEventListener('message', onMessage)
    self.postMessage({ type: 'scribe-db-need-storage', sab })
  })
}

worker({
  async init(options) {
    try {
      const meta = options.meta as WorkerStorageMeta
      const sab = new SharedArrayBuffer(STORAGE_BRIDGE_BYTES)
      await requestStorage(sab)
      const pglite = new PGlite({
        fs: createSabPGliteFs(sab, { maxPages: meta.maxPages }),
        startParams: crashSafeStartParams(),
      })
      await pglite.waitReady
      return pglite
    } catch (err) {
      // PGliteWorker has no channel for init failures: without this the
      // page would wait forever for a database that will never be ready.
      const error = err as Error
      self.postMessage({
        type: 'scribe-db-init-error',
        name: error?.name ?? 'Error',
        message: error?.message ?? String(err),
      })
      throw err
    }
  },
})
