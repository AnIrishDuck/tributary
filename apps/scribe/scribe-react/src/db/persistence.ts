import { PGlite, PGliteInterface } from '@electric-sql/pglite'
import { PGliteWorker } from '@electric-sql/pglite/worker'
import {
  canUseWorkerStorage,
  createPreloadedPGliteFs,
  crashSafeStartParams,
  openStorage,
  STORAGE_DB_PREFIX,
  storageDatabaseName,
} from 'tributary-client'

/**
 * Local database persistence.
 *
 * The PGlite data directory is stored in IndexedDB through tomefs, as 8 KB
 * pages, optionally encrypted. There are two ways of running it:
 *
 *   'worker'   PGlite runs in a Web Worker and loads pages on demand, so
 *              memory stays bounded however large the database grows, and
 *              all tabs share one Postgres instance. Needs cross-origin
 *              isolation (the COOP/COEP headers in vercel.json and
 *              vite.config.ts).
 *
 *   'preload'  PGlite runs on the main thread and reads the whole database
 *              into memory at startup. Used when the page is not
 *              cross-origin isolated. Only one tab may have the database
 *              open at a time.
 *
 * Both modes read and write the same storage, so a browser can move
 * between them from one session to the next.
 */
export type PersistenceMode = 'worker' | 'preload'

/** tomefs page cache size for worker mode: 8192 pages of 8 KB = 64 MB. */
const WORKER_CACHE_PAGES = 8192

/** How long to wait for the database worker before reporting a failure. */
const WORKER_READY_TIMEOUT_MS = 60_000

/** Passed to the PGlite worker through PGliteWorker's `meta` option. */
export interface WorkerStorageMeta {
  maxPages?: number
}

/** Thrown when another tab already has the database open (preload mode). */
export class DatabaseInUseError extends Error {
  constructor(dbName: string) {
    super(`The local database "${dbName}" is already open in another tab. Close the other tab and reload.`)
    this.name = 'DatabaseInUseError'
  }
}

let dbPromise: Promise<PGliteInterface> | null = null
let closeCurrent: (() => Promise<void>) | null = null
let currentDbName: string | null = null
let currentMode: PersistenceMode | null = null

/**
 * Get or create the PGlite instance.
 *
 * @param dbName - Logical database name (optional, defaults to 'scribe-db')
 * @param encryptionKey - Optional 32-byte nacl.secretbox key for at-rest encryption.
 *   When provided, all data persisted to IndexedDB is encrypted. Derive this
 *   from the user's login via deriveStorageKey().
 * @returns PGlite-compatible instance, ready for queries.
 * @throws StorageKeyError if the stored database was written with a different key.
 * @throws DatabaseInUseError in preload mode if another tab holds the database.
 */
export function getPGlite(dbName?: string, encryptionKey?: Uint8Array): Promise<PGliteInterface> {
  if (dbPromise) {
    return dbPromise
  }

  const databaseName = dbName || 'scribe-db'
  currentDbName = databaseName
  currentMode = canUseWorkerStorage() ? 'worker' : 'preload'

  const opening = currentMode === 'worker'
    ? openInWorker(databaseName, encryptionKey)
    : openPreloaded(databaseName, encryptionKey)

  const promise: Promise<PGliteInterface> = opening.catch((err) => {
    // Allow a later retry (e.g. after re-entering the password), unless a
    // newer open has already replaced this one.
    if (dbPromise === promise) {
      dbPromise = null
      closeCurrent = null
      currentDbName = null
      currentMode = null
    }
    throw err
  })
  dbPromise = promise
  return promise
}

async function openInWorker(dbName: string, encryptionKey?: Uint8Array): Promise<PGliteInterface> {
  // Check the key here first. If another tab is already the leader this
  // tab never opens storage itself, so this is the only place a wrong key
  // would be noticed; it also gives a prompt, typed error.
  const probe = await openStorage({ dbName, encryptionKey })
  probe.close()

  const worker = new Worker(new URL('./pglite-worker.ts', import.meta.url), { type: 'module' })
  let storageWorker: Worker | null = null
  const terminate = () => {
    worker.terminate()
    storageWorker?.terminate()
    storageWorker = null
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const failed = new Promise<never>((_, reject) => {
    worker.addEventListener('message', (event) => {
      if (event.data?.type === 'scribe-db-need-storage') {
        // This tab's worker became the leader: give it a storage worker.
        // The key goes straight to the storage worker; Postgres's worker
        // never holds it.
        storageWorker?.terminate()
        storageWorker = startStorageWorker(worker, event.data.sab, { dbName, encryptionKey })
      } else if (event.data?.type === 'scribe-db-init-error') {
        const error = new Error(event.data.message)
        error.name = event.data.name
        reject(error)
      }
    })
    worker.addEventListener('error', (event) => {
      reject(new Error(`database worker failed: ${event.message || 'could not load worker'}`))
    })
    timer = setTimeout(
      () => reject(new Error('database worker did not become ready in time')),
      WORKER_READY_TIMEOUT_MS,
    )
  })
  // The open may already have settled by the time a late failure arrives.
  failed.catch(() => {})

  try {
    const meta: WorkerStorageMeta = { maxPages: WORKER_CACHE_PAGES }
    const db = new PGliteWorker(worker, {
      // Scopes leader election and tab-to-leader messaging to this database.
      id: storageDatabaseName(dbName),
      meta,
    })
    // waitReady resolves once a leader (this tab or another) has Postgres
    // running and has accepted this tab's connection.
    await Promise.race([db.waitReady, failed])
    closeCurrent = async () => {
      // PGliteWorker.close() only terminates the worker. Checkpoint and
      // flush first so the next start has little or no WAL to replay.
      try {
        await db.exec('CHECKPOINT')
        await db.syncToFs()
      } catch (err) {
        console.warn('[persistence] final flush failed; the database will recover on next start:', err)
      }
      await db.close()
      terminate()
    }
    return db
  } catch (err) {
    terminate()
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Start the storage worker for a PGlite worker that has become leader, and
 * tell that worker when storage is being served (or why it cannot be).
 */
function startStorageWorker(
  pgliteWorker: Worker,
  sab: SharedArrayBuffer,
  options: { dbName: string; encryptionKey?: Uint8Array },
): Worker {
  const storage = new Worker(new URL('./storage-worker.ts', import.meta.url), { type: 'module' })
  storage.onmessage = (event) => {
    if (event.data?.type === 'ready') {
      pgliteWorker.postMessage({ type: 'scribe-db-storage-ready' })
    } else if (event.data?.type === 'error') {
      pgliteWorker.postMessage({
        type: 'scribe-db-storage-error',
        name: event.data.name,
        message: event.data.message,
      })
    }
  }
  storage.onerror = (event) => {
    pgliteWorker.postMessage({
      type: 'scribe-db-storage-error',
      name: 'Error',
      message: `storage worker failed: ${event.message || 'could not load worker'}`,
    })
  }
  storage.postMessage({ sab, options })
  return storage
}

async function openPreloaded(dbName: string, encryptionKey?: Uint8Array): Promise<PGliteInterface> {
  const releaseLock = await acquireExclusive(dbName)
  try {
    const storage = await createPreloadedPGliteFs({ dbName, encryptionKey })
    try {
      const db = new PGlite({
        fs: storage.fs,
        startParams: crashSafeStartParams(),
        // Persisting after a query does not block the next one.
        relaxedDurability: true,
      })
      await db.waitReady
      // A new database is tens of megabytes, written in one transaction.
      // Wait for it here: with relaxed durability nothing else would, and a
      // tab closed in the next second or two would otherwise keep nothing.
      await storage.fs.syncToFs()
      closeCurrent = async () => {
        try {
          await db.close()
        } finally {
          storage.dispose()
          releaseLock()
        }
      }
      return db
    } catch (err) {
      storage.dispose()
      throw err
    }
  } catch (err) {
    releaseLock()
    throw err
  }
}

/**
 * Take an exclusive, tab-lifetime lock on a database. Two independent
 * Postgres instances writing the same storage would corrupt it.
 */
async function acquireExclusive(dbName: string): Promise<() => void> {
  if (typeof navigator === 'undefined' || !navigator.locks) {
    return () => {}
  }
  return new Promise((resolve, reject) => {
    navigator.locks.request(
      `scribe-db-exclusive:${storageDatabaseName(dbName)}`,
      { ifAvailable: true },
      (lock) => {
        if (!lock) {
          reject(new DatabaseInUseError(dbName))
          return undefined
        }
        // Hold the lock until release() is called (or the tab goes away).
        return new Promise<void>((release) => resolve(release))
      },
    ).catch(reject)
  })
}

/**
 * Close the PGlite instance
 * Should be called on application shutdown
 */
export async function closePGlite(): Promise<void> {
  const pending = dbPromise
  dbPromise = null
  currentDbName = null
  currentMode = null
  // Let an in-flight open finish so its resources can be released.
  if (pending) {
    await pending.catch(() => {})
  }
  const close = closeCurrent
  closeCurrent = null
  await close?.()
}

/**
 * Close PGlite and wipe all IndexedDB databases.
 * Used as a nuclear recovery option (e.g. "Clear Local Data & Retry").
 */
export async function wipePGlite(): Promise<void> {
  await closePGlite()
  await deleteIndexedDBs(() => true)
}

/**
 * IndexedDB database names that have held the logical database `dbName`:
 * the current tomefs storage, and the IDBFS databases used before tomefs
 * (PGlite's IdbFs stored data under `/pglite/{name}`).
 */
function matchesDatabase(idbName: string, dbName: string): boolean {
  return (
    idbName === storageDatabaseName(dbName) ||
    idbName === dbName ||
    idbName.startsWith(`/pglite/${dbName}`)
  )
}

/**
 * Close PGlite and wipe IndexedDB databases belonging to a given logical
 * database, in both the current and the legacy storage formats.
 */
export async function wipeDatabase(dbName: string): Promise<void> {
  await closePGlite()
  await deleteIndexedDBs((name) => matchesDatabase(name, dbName))
}

/**
 * Delete databases left behind by the IDBFS storage used before tomefs.
 *
 * Those hold Postgres 17 data directories, which the current PGlite
 * (Postgres 19) cannot open, so they are dead weight against the storage
 * quota. The data itself is a cache of the server's streams and is
 * re-synced into the new storage.
 *
 * Only touches databases for `dbNames`, and never the tomefs storage.
 */
export async function deleteLegacyDatabases(dbNames: string[]): Promise<void> {
  await deleteIndexedDBs(
    (name) =>
      !name.startsWith(STORAGE_DB_PREFIX) &&
      dbNames.some((dbName) => name === dbName || name === `/pglite/${dbName}`),
  )
}

/**
 * Delete IndexedDB databases matching a predicate.
 */
async function deleteIndexedDBs(predicate: (name: string) => boolean): Promise<void> {
  if (typeof indexedDB !== 'undefined' && indexedDB.databases) {
    const databases = await indexedDB.databases()
    await Promise.all(
      databases
        .filter((db): db is IDBDatabaseInfo & { name: string } => db.name != null && predicate(db.name))
        .map((db) => new Promise<void>((resolve) => {
          const req = indexedDB.deleteDatabase(db.name)
          req.onsuccess = () => {
            console.log(`[deleteIndexedDBs] deleteDatabase("${db.name}") succeeded`)
            resolve()
          }
          req.onerror = () => {
            console.error(`[deleteIndexedDBs] deleteDatabase("${db.name}") failed:`, req.error)
            resolve()
          }
          // onblocked fires when other connections are still open.
          // Wait up to 2s for connections to close (onsuccess/onerror will
          // resolve normally if they do).  If still blocked, resolve anyway
          // so the page reload can proceed — the reload itself will close
          // the lingering connections.
          req.onblocked = () => {
            console.warn(`[deleteIndexedDBs] deleteDatabase("${db.name}") blocked — waiting up to 2s`)
            setTimeout(resolve, 2000)
          }
        }))
    )
  }
}

/**
 * Get the database name being used
 */
export function getDatabaseName(): string {
  return currentDbName || 'scribe-db'
}

/**
 * How the open database is being run, or null if none is open.
 */
export function getPersistenceMode(): PersistenceMode | null {
  return currentMode
}
