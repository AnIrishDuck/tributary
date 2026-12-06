import { describe, it, expect, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { PGlite } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import { EncryptedIdbFs } from '../src/encryptedIdbFs'
import {
  MemorySnapshotStore,
  SnapshotFormatError,
  SnapshotScheduler,
  SnapshotStore,
  decodeSnapshot,
  encodeSnapshot,
  idbDatabaseExists,
  readSnapshot,
  writeSnapshot,
} from '../src/snapshot'

const CANARY = 'CANARY_PHRASE_5f1c0be2a7'

function newKey(): Uint8Array {
  return nacl.randomBytes(nacl.secretbox.keyLength)
}

function containsString(haystack: Uint8Array, needle: string): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle, 'utf8'))
}

async function createDbWithNotes(): Promise<PGlite> {
  const db = new PGlite()
  await db.exec('CREATE TABLE notes (id INT PRIMARY KEY, body TEXT NOT NULL)')
  await db.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [1, CANARY])
  return db
}

async function noteBodies(db: PGlite): Promise<string[]> {
  const result = await db.query<{ body: string }>('SELECT body FROM notes ORDER BY id')
  return result.rows.map((r) => r.body)
}

/** A store whose writes can be made to fail, to exercise error handling. */
class FailingSnapshotStore implements SnapshotStore {
  failWrites = false
  writes = 0
  private inner = new MemorySnapshotStore()

  read(name: string) {
    return this.inner.read(name)
  }

  async write(name: string, data: Uint8Array) {
    if (this.failWrites) throw new Error('disk full')
    this.writes++
    await this.inner.write(name, data)
  }

  remove(name: string) {
    return this.inner.remove(name)
  }
}

describe('encodeSnapshot / decodeSnapshot', () => {
  const tarball = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])

  it('round-trips a plaintext snapshot', () => {
    expect(decodeSnapshot(encodeSnapshot(tarball))).toEqual(tarball)
  })

  it('round-trips an encrypted snapshot', () => {
    const key = newKey()
    expect(decodeSnapshot(encodeSnapshot(tarball, key), key)).toEqual(tarball)
  })

  it('rejects an encrypted snapshot opened with the wrong key', () => {
    const encoded = encodeSnapshot(tarball, newKey())
    expect(() => decodeSnapshot(encoded, newKey())).toThrow(SnapshotFormatError)
  })

  it('rejects an encrypted snapshot opened without a key', () => {
    const encoded = encodeSnapshot(tarball, newKey())
    expect(() => decodeSnapshot(encoded)).toThrow(/no key was given/)
  })

  it('rejects a plaintext snapshot when a key is given', () => {
    expect(() => decodeSnapshot(encodeSnapshot(tarball), newKey())).toThrow(/not encrypted/)
  })

  it('rejects a tampered encrypted snapshot', () => {
    const key = newKey()
    const encoded = encodeSnapshot(tarball, key)
    encoded[encoded.length - 1] ^= 0xff
    expect(() => decodeSnapshot(encoded, key)).toThrow(SnapshotFormatError)
  })

  it('rejects a corrupted plaintext snapshot', () => {
    const encoded = encodeSnapshot(tarball)
    encoded[encoded.length - 1] ^= 0xff
    expect(() => decodeSnapshot(encoded)).toThrow(/hash mismatch/)
  })

  it('rejects a truncated plaintext snapshot', () => {
    const encoded = encodeSnapshot(tarball)
    expect(() => decodeSnapshot(encoded.subarray(0, 20))).toThrow(/truncated/)
    expect(() => decodeSnapshot(encoded.subarray(0, encoded.length - 1))).toThrow(/hash mismatch/)
  })

  it('rejects data that is not a snapshot', () => {
    expect(() => decodeSnapshot(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]))).toThrow(/bad magic/)
    expect(() => decodeSnapshot(new Uint8Array(0))).toThrow(/bad magic/)
  })

  it('rejects an unknown version', () => {
    const encoded = encodeSnapshot(tarball)
    encoded[4] = 99
    expect(() => decodeSnapshot(encoded)).toThrow(/version 99/)
  })
})

describe('MemorySnapshotStore', () => {
  it('returns null for a missing snapshot', async () => {
    expect(await new MemorySnapshotStore().read('missing')).toBeNull()
  })

  it('stores a copy, so later mutation of the input does not leak in', async () => {
    const store = new MemorySnapshotStore()
    const data = new Uint8Array([1, 2, 3])
    await store.write('a', data)
    data[0] = 9
    expect(await store.read('a')).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('removes snapshots, and removing a missing one is a no-op', async () => {
    const store = new MemorySnapshotStore()
    await store.write('a', new Uint8Array([1]))
    await store.remove('a')
    await store.remove('a')
    expect(await store.read('a')).toBeNull()
  })
})

describe('writeSnapshot / readSnapshot', () => {
  it('restores a database from a plaintext snapshot', async () => {
    const store = new MemorySnapshotStore()
    const original = await createDbWithNotes()
    const bytes = await writeSnapshot(original, store, 'db')
    expect(bytes).toBeGreaterThan(0)
    await original.close()

    const loadDataDir = await readSnapshot(store, 'db')
    expect(loadDataDir).not.toBeNull()
    const restored = new PGlite({ loadDataDir: loadDataDir! })
    expect(await noteBodies(restored)).toEqual([CANARY])
    await restored.close()
  })

  it('restores a database from an encrypted snapshot', async () => {
    const store = new MemorySnapshotStore()
    const key = newKey()
    const original = await createDbWithNotes()
    await writeSnapshot(original, store, 'db', key)
    await original.close()

    const restored = new PGlite({ loadDataDir: (await readSnapshot(store, 'db', key))! })
    expect(await noteBodies(restored)).toEqual([CANARY])
    await restored.close()
  })

  it('includes rows committed just before the snapshot, without a clean shutdown', async () => {
    const store = new MemorySnapshotStore()
    const original = await createDbWithNotes()
    await original.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [2, 'second'])
    await writeSnapshot(original, store, 'db')
    // The original is deliberately left open: a snapshot must be restorable
    // even if the app is killed right after writing it.

    const restored = new PGlite({ loadDataDir: (await readSnapshot(store, 'db'))! })
    expect(await noteBodies(restored)).toEqual([CANARY, 'second'])
    await restored.close()
    await original.close()
  })

  it('keeps the restored database writable', async () => {
    const store = new MemorySnapshotStore()
    const original = await createDbWithNotes()
    await writeSnapshot(original, store, 'db')
    await original.close()

    const restored = new PGlite({ loadDataDir: (await readSnapshot(store, 'db'))! })
    await restored.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [2, 'after restore'])
    expect(await noteBodies(restored)).toEqual([CANARY, 'after restore'])
    await restored.close()
  })

  it('hides data at rest when encrypted, and not when plaintext', async () => {
    const store = new MemorySnapshotStore()
    const db = await createDbWithNotes()
    // 'none' keeps the tarball uncompressed so the canary is searchable.
    const tarball = new Uint8Array(await (await db.dumpDataDir('none')).arrayBuffer())
    await db.close()

    await store.write('plain', encodeSnapshot(tarball))
    await store.write('encrypted', encodeSnapshot(tarball, newKey()))

    expect(containsString((await store.read('plain'))!, CANARY)).toBe(true)
    expect(containsString((await store.read('encrypted'))!, CANARY)).toBe(false)
  })

  it('returns null when there is no snapshot', async () => {
    expect(await readSnapshot(new MemorySnapshotStore(), 'db')).toBeNull()
  })

  it('throws when the snapshot cannot be decoded with the given key', async () => {
    const store = new MemorySnapshotStore()
    const db = await createDbWithNotes()
    await writeSnapshot(db, store, 'db', newKey())
    await db.close()

    await expect(readSnapshot(store, 'db', newKey())).rejects.toThrow(SnapshotFormatError)
  })

  it('restores a snapshot into an encrypted IndexedDB filesystem', async () => {
    const store = new MemorySnapshotStore()
    const key = newKey()
    const original = await createDbWithNotes()
    await writeSnapshot(original, store, 'db', key)
    await original.close()

    const restored = new PGlite({
      fs: new EncryptedIdbFs('snapshot-restore-encrypted', key) as any,
      loadDataDir: (await readSnapshot(store, 'db', key))!,
    })
    expect(await noteBodies(restored)).toEqual([CANARY])
    await restored.close()

    // The restored data persisted: reopening without a snapshot still has it.
    const reopened = new PGlite({
      fs: new EncryptedIdbFs('snapshot-restore-encrypted', key) as any,
    })
    expect(await noteBodies(reopened)).toEqual([CANARY])
    await reopened.close()
  })
})

describe('idbDatabaseExists', () => {
  it('is false for a database that was never created', async () => {
    expect(await idbDatabaseExists('never-created')).toBe(false)
  })

  it('is true for a database PGlite created in IndexedDB', async () => {
    const db = new PGlite('idb://exists-plain')
    await db.exec('SELECT 1')
    await db.close()
    expect(await idbDatabaseExists('exists-plain')).toBe(true)
  })

  it('is true for a database created through EncryptedIdbFs', async () => {
    const db = new PGlite({ fs: new EncryptedIdbFs('exists-encrypted', newKey()) as any })
    await db.exec('SELECT 1')
    await db.close()
    expect(await idbDatabaseExists('exists-encrypted')).toBe(true)
  })

  it('is false for an IndexedDB database that holds no Postgres data', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('/pglite/exists-empty')
      req.onupgradeneeded = () => req.result.createObjectStore('FILE_DATA')
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
      req.onerror = () => reject(req.error)
    })
    expect(await idbDatabaseExists('exists-empty')).toBe(false)
  })
})

describe('SnapshotScheduler', () => {
  it('takes a first snapshot, then skips while nothing changes', async () => {
    const store = new FailingSnapshotStore()
    const db = await createDbWithNotes()
    const scheduler = new SnapshotScheduler({ db, store, name: 'db' })

    expect(await scheduler.snapshotIfChanged()).toBe(true)
    expect(await scheduler.snapshotIfChanged()).toBe(false)
    expect(await scheduler.snapshotIfChanged()).toBe(false)
    expect(store.writes).toBe(1)
    await db.close()
  })

  it('does not treat reads as changes', async () => {
    const store = new FailingSnapshotStore()
    const db = await createDbWithNotes()
    const scheduler = new SnapshotScheduler({ db, store, name: 'db' })

    await scheduler.snapshotIfChanged()
    await noteBodies(db)
    expect(await scheduler.snapshotIfChanged()).toBe(false)
    expect(store.writes).toBe(1)
    await db.close()
  })

  it('snapshots again after a write, and the new snapshot has the new data', async () => {
    const store = new FailingSnapshotStore()
    const db = await createDbWithNotes()
    const scheduler = new SnapshotScheduler({ db, store, name: 'db' })

    await scheduler.snapshotIfChanged()
    await db.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [2, 'second'])
    expect(await scheduler.snapshotIfChanged()).toBe(true)
    expect(store.writes).toBe(2)
    await db.close()

    const restored = new PGlite({ loadDataDir: (await readSnapshot(store, 'db'))! })
    expect(await noteBodies(restored)).toEqual([CANARY, 'second'])
    await restored.close()
  })

  it('shares one snapshot between overlapping calls', async () => {
    const store = new FailingSnapshotStore()
    const db = await createDbWithNotes()
    const scheduler = new SnapshotScheduler({ db, store, name: 'db' })

    const results = await Promise.all([
      scheduler.snapshotIfChanged(),
      scheduler.snapshotIfChanged(),
      scheduler.snapshotIfChanged(),
    ])
    expect(results).toEqual([true, true, true])
    expect(store.writes).toBe(1)
    await db.close()
  })

  it('reports a failed write, keeps the old snapshot, and retries next time', async () => {
    const store = new FailingSnapshotStore()
    const errors: unknown[] = []
    const db = await createDbWithNotes()
    const scheduler = new SnapshotScheduler({
      db,
      store,
      name: 'db',
      onError: (err) => errors.push(err),
    })

    await scheduler.snapshotIfChanged()
    const before = await store.read('db')

    await db.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [2, 'second'])
    store.failWrites = true
    expect(await scheduler.snapshotIfChanged()).toBe(false)
    expect(errors).toHaveLength(1)
    expect(await store.read('db')).toEqual(before)

    store.failWrites = false
    expect(await scheduler.snapshotIfChanged()).toBe(true)
    expect(store.writes).toBe(2)
    await db.close()
  })

  it('encrypts snapshots when given a key', async () => {
    const store = new MemorySnapshotStore()
    const key = newKey()
    const db = await createDbWithNotes()
    await new SnapshotScheduler({ db, store, name: 'db', key }).snapshotIfChanged()
    await db.close()

    await expect(readSnapshot(store, 'db')).rejects.toThrow(/no key was given/)
    expect(await readSnapshot(store, 'db', key)).not.toBeNull()
  })

  it('snapshots on its timer once started, and not after stop', async () => {
    const store = new FailingSnapshotStore()
    const db = await createDbWithNotes()
    const scheduler = new SnapshotScheduler({ db, store, name: 'db', intervalMs: 20 })

    scheduler.start()
    await vi.waitFor(() => expect(store.writes).toBe(1), { timeout: 5000 })
    scheduler.stop()

    await db.query('INSERT INTO notes (id, body) VALUES ($1, $2)', [2, 'second'])
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(store.writes).toBe(1)
    await db.close()
  })
})
