import { connectTributaryWorker, type RemoteTributary } from 'tributary-client'
import type { ScribeWorkerConfig } from './workerConfig'

/** How long to wait for the worker to flush and close before terminating it. */
const CLOSE_TIMEOUT_MS = 5000

/**
 * This tab's connection to the Tributary worker, which hosts the PGlite
 * database (persisted to IndexedDB), the Tributary client and background sync.
 */
let current: { remote: RemoteTributary; worker: Worker; dbName: string } | null = null

/**
 * Start (or return) this tab's Tributary worker for a database.
 *
 * All tabs open on the same `dbName` share one database: their workers elect a
 * leader that owns it, and the others relay to the leader. If the leader's tab
 * closes, another tab's worker reopens the database and takes over.
 *
 * @param dbName - Name of the IndexedDB database (defaults to 'scribe-db')
 * @param config - Server settings and, optionally, the 32-byte at-rest
 *   encryption key (derive it from the user's login via deriveStorageKey()).
 */
export function openTributary(dbName: string | undefined, config: ScribeWorkerConfig): RemoteTributary {
  if (current) {
    return current.remote
  }

  const databaseName = dbName || 'scribe-db'
  const worker = new Worker(new URL('./tributary-worker.ts', import.meta.url), {
    type: 'module',
    name: 'tributary',
  })
  const remote = connectTributaryWorker(worker, { name: databaseName, config })
  current = { remote, worker, dbName: databaseName }
  return remote
}

/**
 * Disconnect this tab from the database and stop its worker. If this tab's
 * worker was the leader it closes the database first; another open tab then
 * takes over. Should be called on logout.
 */
export async function closeTributary(): Promise<void> {
  if (!current) return
  const { remote, worker } = current
  current = null
  try {
    await Promise.race([
      remote.close(),
      new Promise<void>((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS)),
    ])
  } finally {
    worker.terminate()
  }
}

/**
 * Close the database and wipe all IndexedDB databases.
 * Used as a nuclear recovery option (e.g. "Clear Local Data & Retry").
 */
export async function wipePGlite(): Promise<void> {
  await closeTributary()
  await deleteIndexedDBs(() => true)
}

/**
 * Close the database and wipe IndexedDB databases belonging to a given logical
 * database.  PGlite's IdbFs stores data under `/pglite/{name}`, so we match
 * both the raw name and the `/pglite/` prefixed variant.
 */
export async function wipeDatabase(dbName: string): Promise<void> {
  await closeTributary()
  const pgliteName = `/pglite/${dbName}`
  await deleteIndexedDBs((name) => name === dbName || name.startsWith(pgliteName))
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
  return current?.dbName || 'scribe-db'
}
