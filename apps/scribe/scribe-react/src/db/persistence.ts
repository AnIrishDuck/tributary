import { PGlite, PGliteInterface } from '@electric-sql/pglite'
import { PGliteWorker } from '@electric-sql/pglite/worker'
import {
  EncryptedIdbFs,
  SnapshotScheduler,
  SnapshotStore,
  idbDatabaseExists,
  readSnapshot,
} from 'tributary-client'
import { getPlatform } from 'scribe-react-common/src/platform'

/**
 * Whether to run PGlite in a background Web Worker or in the foreground
 * (main thread). Foreground avoids worker overhead but blocks the UI during
 * heavy queries; background keeps the main thread free.
 */
const USE_BACKGROUND_WORKER = false

/**
 * PGlite database instance with IndexedDB persistence
 */
let dbInstance: PGliteInterface | null = null
let currentDbName: string | null = null

/**
 * Get or create the PGlite instance.
 *
 * When USE_BACKGROUND_WORKER is true the instance is a PGliteWorker backed by
 * a dedicated Web Worker thread. When false the instance runs directly on the
 * main thread.
 *
 * @param dbName - Name of the IndexedDB database (optional, defaults to 'scribe-db')
 * @param encryptionKey - Optional 32-byte nacl.secretbox key for at-rest encryption.
 *   When provided, all data persisted to IndexedDB is encrypted. Derive this
 *   from the user's login via deriveStorageKey().
 * @param loadDataDir - Optional data directory tarball to initialise a new
 *   database from (see findRestoreSnapshot). Only valid when no database
 *   exists yet under this name.
 * @returns PGlite-compatible instance
 */
export function getPGlite(
  dbName?: string,
  encryptionKey?: Uint8Array,
  loadDataDir?: Blob
): PGliteInterface {
  if (dbInstance) {
    return dbInstance
  }

  const databaseName = dbName || 'scribe-db'
  currentDbName = databaseName

  if (encryptionKey) {
    // Encrypted at-rest storage — uses our custom filesystem
    dbInstance = new PGlite({
      fs: new EncryptedIdbFs(databaseName, encryptionKey) as any,
      relaxedDurability: true,
      loadDataDir,
    })
  } else if (USE_BACKGROUND_WORKER) {
    dbInstance = new PGliteWorker(
      new Worker(new URL('./pglite-worker.ts', import.meta.url), {
        type: 'module',
      }),
      {
        dataDir: `idb://${databaseName}`,
        relaxedDurability: true,
        loadDataDir,
      },
    )
  } else {
    dbInstance = new PGlite({
      dataDir: `idb://${databaseName}`,
      relaxedDurability: true,
      loadDataDir,
    })
  }

  return dbInstance
}

/**
 * Close the PGlite instance
 * Should be called on application shutdown
 *
 * If snapshots are running, a final snapshot is taken first so the durable
 * copy matches what was closed. Pass `finalSnapshot: false` when the data is
 * about to be discarded.
 */
export async function closePGlite(options: { finalSnapshot?: boolean } = {}): Promise<void> {
  await stopSnapshots(options.finalSnapshot ?? true)
  if (dbInstance) {
    await dbInstance.close()
    dbInstance = null
    currentDbName = null
  }
}

/**
 * Close PGlite and wipe all IndexedDB databases.
 * Used as a nuclear recovery option (e.g. "Clear Local Data & Retry").
 */
export async function wipePGlite(): Promise<void> {
  await closePGlite({ finalSnapshot: false })
  await deleteIndexedDBs(() => true)
}

/**
 * Close PGlite and wipe IndexedDB databases belonging to a given logical
 * database.  PGlite's IdbFs stores data under `/pglite/{name}`, so we match
 * both the raw name and the `/pglite/` prefixed variant.
 *
 * On platforms that keep durable snapshots, the database's snapshot is
 * removed too.
 */
export async function wipeDatabase(dbName: string): Promise<void> {
  await closePGlite({ finalSnapshot: false })
  const { snapshots } = getPlatform()
  // Remove the snapshot first: if it outlived the database, the next launch
  // would restore the data the user just asked to clear.
  if (snapshots) {
    try {
      await snapshots.remove(dbName)
    } catch (err) {
      console.error(`[wipeDatabase] failed to remove snapshot "${dbName}":`, err)
    }
  }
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
  return currentDbName || 'scribe-db'
}

// ── Snapshots ───────────────────────────────────────────────────────────
//
// On platforms with a durable snapshot location (see Platform.snapshots),
// the database is periodically copied there, and restored from there when
// IndexedDB has been cleared by the OS. Snapshots are named after the
// database they belong to.

let snapshotScheduler: SnapshotScheduler | null = null
let removeSnapshotListeners: (() => void) | null = null

/**
 * Look for a snapshot to initialise a database from.
 *
 * Returns a tarball for getPGlite's `loadDataDir` when the database is
 * missing from IndexedDB and a usable snapshot exists; otherwise undefined.
 * An unreadable snapshot (e.g. written under a previous password) is logged
 * and skipped, so the app falls back to an empty database and a re-sync.
 */
export async function findRestoreSnapshot(
  snapshots: SnapshotStore,
  dbName: string,
  encryptionKey?: Uint8Array
): Promise<Blob | undefined> {
  try {
    if (await idbDatabaseExists(dbName)) return undefined
    const snapshot = await readSnapshot(snapshots, dbName, encryptionKey)
    if (snapshot) {
      console.info(`[snapshots] database "${dbName}" is missing — restoring from snapshot`)
    }
    return snapshot ?? undefined
  } catch (err) {
    console.error(`[snapshots] could not restore "${dbName}" from snapshot:`, err)
    return undefined
  }
}

/**
 * Open the database for the app, using the platform's durable snapshots when
 * it has them: restore from the snapshot if IndexedDB has lost the database,
 * then keep the snapshot up to date.
 *
 * On platforms without snapshots this is the same as getPGlite().
 */
export async function openPGlite(
  dbName: string,
  encryptionKey?: Uint8Array
): Promise<PGliteInterface> {
  const { snapshots } = getPlatform()
  if (!snapshots) return getPGlite(dbName, encryptionKey)

  const restore = await findRestoreSnapshot(snapshots, dbName, encryptionKey)
  const db = getPGlite(dbName, encryptionKey, restore)
  startSnapshots(snapshots, dbName, encryptionKey)
  return db
}

/**
 * Start keeping a snapshot of the open database up to date: on a timer, and
 * whenever the app is hidden (on mobile, the last reliable moment before the
 * OS may kill it).
 */
export function startSnapshots(
  snapshots: SnapshotStore,
  dbName: string,
  encryptionKey?: Uint8Array
): void {
  if (!dbInstance || snapshotScheduler) return

  const scheduler = new SnapshotScheduler({
    db: dbInstance,
    store: snapshots,
    name: dbName,
    key: encryptionKey,
    onError: (err) => console.error('[snapshots] snapshot failed:', err),
  })
  scheduler.start()
  snapshotScheduler = scheduler

  const onHidden = () => {
    if (document.visibilityState === 'hidden') void scheduler.snapshotIfChanged()
  }
  const onPageHide = () => void scheduler.snapshotIfChanged()
  document.addEventListener('visibilitychange', onHidden)
  window.addEventListener('pagehide', onPageHide)
  removeSnapshotListeners = () => {
    document.removeEventListener('visibilitychange', onHidden)
    window.removeEventListener('pagehide', onPageHide)
  }
}

/** Stop the scheduler, optionally taking a final snapshot if anything changed. */
async function stopSnapshots(finalSnapshot: boolean): Promise<void> {
  if (!snapshotScheduler) return
  const scheduler = snapshotScheduler
  snapshotScheduler = null
  removeSnapshotListeners?.()
  removeSnapshotListeners = null
  scheduler.stop()
  if (finalSnapshot) await scheduler.snapshotIfChanged()
}
