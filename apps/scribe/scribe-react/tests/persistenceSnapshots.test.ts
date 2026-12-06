import { describe, it, expect, afterEach } from 'vitest'
import 'fake-indexeddb/auto'
import nacl from 'tweetnacl'
import { MemorySnapshotStore, encodeSnapshot } from 'tributary-client'
import { CachedKeyValueStore, MemoryKeyValueBackend, resetPlatform, setPlatform } from 'scribe-react-common/src/platform'
import {
  closePGlite,
  findRestoreSnapshot,
  getPGlite,
  openPGlite,
  startSnapshots,
  wipeDatabase,
} from '../src/db/persistence'

const CANARY = 'CANARY_PHRASE_persistence_31d7'

let dbCounter = 0
function uniqueDbName(): string {
  return `persistence-snapshots-${Date.now()}-${dbCounter++}`
}

/** Simulate the OS reclaiming the webview's storage for a database. */
function evictFromIndexedDb(dbName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`/pglite/${dbName}`)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

async function writeCanary(dbName: string, key?: Uint8Array) {
  const db = getPGlite(dbName, key)
  await db.exec('CREATE TABLE notes (id INT PRIMARY KEY, body TEXT NOT NULL)')
  await db.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [1, CANARY])
}

async function readNotes(dbName: string, key?: Uint8Array, restore?: Blob): Promise<string[]> {
  const db = getPGlite(dbName, key, restore)
  const result = await db.query<{ body: string }>('SELECT body FROM notes ORDER BY id')
  return result.rows.map((r) => r.body)
}

async function installPlatformWithSnapshots(snapshots: MemorySnapshotStore) {
  setPlatform({
    name: 'tauri',
    storage: await CachedKeyValueStore.open(new MemoryKeyValueBackend()),
    snapshots,
    appBaseUrl: 'https://scribe.example/',
    authSessionInStorage: true,
  })
}

describe('database snapshots', () => {
  afterEach(async () => {
    await closePGlite({ finalSnapshot: false })
    resetPlatform()
  })

  it('restores a database that IndexedDB does not have', async () => {
    const snapshots = new MemorySnapshotStore()
    const dbName = uniqueDbName()

    await writeCanary(dbName)
    startSnapshots(snapshots, dbName)
    await closePGlite()

    // PGlite's unencrypted IdbFs leaves its IndexedDB connection open after
    // close, so the database cannot be deleted from within one process.
    // Stand in for eviction by restoring under a name IndexedDB has never
    // seen. (The encrypted test below deletes the real database.)
    const evictedName = uniqueDbName()
    await snapshots.write(evictedName, (await snapshots.read(dbName))!)

    const restore = await findRestoreSnapshot(snapshots, evictedName)
    expect(restore).toBeInstanceOf(Blob)
    expect(await readNotes(evictedName, undefined, restore)).toEqual([CANARY])
  })

  it('restores an encrypted database with its storage key', async () => {
    const snapshots = new MemorySnapshotStore()
    const dbName = uniqueDbName()
    const key = nacl.randomBytes(nacl.secretbox.keyLength)

    await writeCanary(dbName, key)
    startSnapshots(snapshots, dbName, key)
    await closePGlite()

    await evictFromIndexedDb(dbName)

    const restore = await findRestoreSnapshot(snapshots, dbName, key)
    expect(restore).toBeInstanceOf(Blob)
    expect(await readNotes(dbName, key, restore)).toEqual([CANARY])
  })

  it('does not restore while the database is still in IndexedDB', async () => {
    const snapshots = new MemorySnapshotStore()
    const dbName = uniqueDbName()

    await writeCanary(dbName)
    startSnapshots(snapshots, dbName)
    await closePGlite()

    expect(await findRestoreSnapshot(snapshots, dbName)).toBeUndefined()
    expect(await readNotes(dbName)).toEqual([CANARY])
  })

  it('has nothing to restore when no snapshot was ever taken', async () => {
    expect(await findRestoreSnapshot(new MemorySnapshotStore(), uniqueDbName())).toBeUndefined()
  })

  it('skips a snapshot it cannot decrypt instead of failing startup', async () => {
    const snapshots = new MemorySnapshotStore()
    const dbName = uniqueDbName()

    await writeCanary(dbName, nacl.randomBytes(nacl.secretbox.keyLength))
    startSnapshots(snapshots, dbName, nacl.randomBytes(nacl.secretbox.keyLength))
    await closePGlite()
    await evictFromIndexedDb(dbName)

    const otherKey = nacl.randomBytes(nacl.secretbox.keyLength)
    expect(await findRestoreSnapshot(snapshots, dbName, otherKey)).toBeUndefined()
  })

  it('takes no final snapshot when closing with finalSnapshot: false', async () => {
    const snapshots = new MemorySnapshotStore()
    const dbName = uniqueDbName()

    await writeCanary(dbName)
    startSnapshots(snapshots, dbName)
    await closePGlite({ finalSnapshot: false })

    expect(await snapshots.read(dbName)).toBeNull()
  })

  it('wiping a database removes its snapshot, so cleared data stays cleared', async () => {
    const snapshots = new MemorySnapshotStore()
    await installPlatformWithSnapshots(snapshots)
    const dbName = uniqueDbName()
    const key = nacl.randomBytes(nacl.secretbox.keyLength)

    await writeCanary(dbName, key)
    startSnapshots(snapshots, dbName, key)
    await closePGlite()
    expect(await snapshots.read(dbName)).not.toBeNull()

    // Reopen so the wipe happens against a live database, as it does in the app.
    getPGlite(dbName, key)
    startSnapshots(snapshots, dbName, key)
    await wipeDatabase(dbName)

    expect(await snapshots.read(dbName)).toBeNull()
    expect(await findRestoreSnapshot(snapshots, dbName, key)).toBeUndefined()
  })

  describe('openPGlite', () => {
    it('opens a plain database when the platform has no snapshots', async () => {
      const dbName = uniqueDbName()
      const db = await openPGlite(dbName)
      const result = await db.query<{ one: number }>('SELECT 1 AS one')
      expect(result.rows[0].one).toBe(1)
    })

    it('snapshots on close and restores on the next open after eviction', async () => {
      const snapshots = new MemorySnapshotStore()
      await installPlatformWithSnapshots(snapshots)
      const dbName = uniqueDbName()
      const key = nacl.randomBytes(nacl.secretbox.keyLength)

      const db = await openPGlite(dbName, key)
      await db.exec('CREATE TABLE notes (id INT PRIMARY KEY, body TEXT NOT NULL)')
      await db.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [1, CANARY])
      await closePGlite()

      await evictFromIndexedDb(dbName)

      const reopened = await openPGlite(dbName, key)
      const result = await reopened.query<{ body: string }>('SELECT body FROM notes')
      expect(result.rows.map((r) => r.body)).toEqual([CANARY])
    })

    it('starts from an empty database when the snapshot is damaged', async () => {
      const snapshots = new MemorySnapshotStore()
      await installPlatformWithSnapshots(snapshots)
      const dbName = uniqueDbName()
      const key = nacl.randomBytes(nacl.secretbox.keyLength)

      const damaged = encodeSnapshot(new Uint8Array(4096).fill(7), key)
      damaged[damaged.length - 1] ^= 0xff
      await snapshots.write(dbName, damaged)

      const db = await openPGlite(dbName, key)
      const result = await db.query<{ one: number }>('SELECT 1 AS one')
      expect(result.rows[0].one).toBe(1)

      // The damaged snapshot is replaced by a good one once the database closes.
      await db.exec('CREATE TABLE notes (id INT PRIMARY KEY, body TEXT NOT NULL)')
      await db.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [1, CANARY])
      await closePGlite()
      await evictFromIndexedDb(dbName)

      const reopened = await openPGlite(dbName, key)
      const notes = await reopened.query<{ body: string }>('SELECT body FROM notes')
      expect(notes.rows.map((r) => r.body)).toEqual([CANARY])
    })
  })
})
