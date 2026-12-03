/**
 * End-to-end validation that encrypted tomefs storage hides data at rest.
 *
 * A real PGlite database is written through tomefs into (fake) IndexedDB,
 * then every byte IndexedDB holds is inspected.
 */
import { describe, it, expect, afterEach } from 'vitest'
import 'fake-indexeddb/auto'
import { PGlite } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import {
  createPreloadedPGliteFs,
  crashSafeStartParams,
  storageDatabaseName,
  StorageKeyError,
} from '../src/index'
import {
  dumpIndexedDB,
  dumpIndexedDBBytes,
  digestIndexedDB,
  anyContains,
  putRaw,
  deleteAllDatabases,
} from './idbTestUtils'

afterEach(deleteAllDatabases)

// Distinctive strings we can search for in raw bytes.
const CANARY = 'CANARY_PHRASE_e8f2a9b7c3d1'
const TABLE_CANARY = 'canary_table_5b1e77'

let counter = 0
const uniqueName = (label: string) => `at-rest-${label}-${process.pid}-${counter++}`

async function openDb(dbName: string, encryptionKey?: Uint8Array) {
  const storage = await createPreloadedPGliteFs({ dbName, encryptionKey })
  const db = new PGlite({ fs: storage.fs, startParams: crashSafeStartParams() })
  await db.waitReady
  return {
    db,
    async close() {
      await db.close()
      storage.dispose()
    },
  }
}

async function writeCanary(db: PGlite) {
  await db.exec(`CREATE TABLE ${TABLE_CANARY} (id SERIAL PRIMARY KEY, body TEXT)`)
  await db.query(`INSERT INTO ${TABLE_CANARY} (body) VALUES ($1)`, [CANARY])
}

describe('encryption at rest: canary phrase visibility', () => {
  it('canary is visible in raw IndexedDB without encryption', async () => {
    const name = uniqueName('plain')
    const { db, close } = await openDb(name)
    await writeCanary(db)
    await close()

    const chunks = await dumpIndexedDBBytes(storageDatabaseName(name))
    expect(chunks.length).toBeGreaterThan(0)
    // Proves the scan would find the canary if it were stored in the clear.
    expect(anyContains(chunks, CANARY)).toBe(true)
    expect(anyContains(chunks, TABLE_CANARY)).toBe(true)
  }, 60_000)

  it('canary is NOT visible in raw IndexedDB with encryption', async () => {
    const name = uniqueName('encrypted')
    const { db, close } = await openDb(name, nacl.randomBytes(32))
    await writeCanary(db)
    await close()

    const chunks = await dumpIndexedDBBytes(storageDatabaseName(name))
    expect(chunks.length).toBeGreaterThan(0)
    // Row data, and catalog data (the table name lives in pg_class).
    expect(anyContains(chunks, CANARY)).toBe(false)
    expect(anyContains(chunks, TABLE_CANARY)).toBe(false)
  }, 60_000)

  it('canary stays hidden without a clean close (WAL and evicted pages)', async () => {
    const name = uniqueName('encrypted-noclose')
    const storage = await createPreloadedPGliteFs({
      dbName: name,
      encryptionKey: nacl.randomBytes(32),
      maxPages: 32,
    })
    const db = new PGlite({ fs: storage.fs, startParams: crashSafeStartParams() })
    await writeCanary(db)
    await db.query(
      `INSERT INTO ${TABLE_CANARY} (body) SELECT $1 || g FROM generate_series(1, 3000) g`,
      [CANARY]
    )
    // No close(): inspect what the per-query syncs left behind.
    const chunks = await dumpIndexedDBBytes(storageDatabaseName(name))
    expect(chunks.length).toBeGreaterThan(100)
    expect(anyContains(chunks, CANARY)).toBe(false)
    await db.close()
    storage.dispose()
  }, 60_000)

  it('every stored page is ciphertext of the expected size', async () => {
    const name = uniqueName('encrypted-sizes')
    const { db, close } = await openDb(name, nacl.randomBytes(32))
    await writeCanary(db)
    await close()

    const records = await dumpIndexedDB(storageDatabaseName(name))
    const pages = records.filter((r) => Array.isArray(r.key))
    expect(pages.length).toBeGreaterThan(100)
    for (const record of pages) {
      const bytes = new Uint8Array(record.value as ArrayBuffer)
      // nonce (24) + tag (16) + page index (4) + page; the key-check page is shorter.
      expect([8192 + 44, 20 + 44]).toContain(bytes.length)
    }
  }, 60_000)
})

describe('encryption at rest: keys and tampering', () => {
  it('data written with a key is readable after reopening with the same key', async () => {
    const name = uniqueName('reopen')
    const key = nacl.randomBytes(32)
    const first = await openDb(name, key)
    await writeCanary(first.db)
    await first.close()

    const second = await openDb(name, key)
    const result = await second.db.query<{ body: string }>(`SELECT body FROM ${TABLE_CANARY}`)
    expect(result.rows).toEqual([{ body: CANARY }])
    await second.close()
  }, 60_000)

  it('opening with the wrong key fails with StorageKeyError and changes nothing', async () => {
    const name = uniqueName('wrong-key')
    const key = nacl.randomBytes(32)
    const first = await openDb(name, key)
    await writeCanary(first.db)
    await first.close()

    const before = await digestIndexedDB(storageDatabaseName(name))
    await expect(openDb(name, nacl.randomBytes(32))).rejects.toBeInstanceOf(StorageKeyError)
    expect(await digestIndexedDB(storageDatabaseName(name))).toBe(before)

    const again = await openDb(name, key)
    expect((await again.db.query(`SELECT count(*)::int AS n FROM ${TABLE_CANARY}`)).rows).toEqual([{ n: 1 }])
    await again.close()
  }, 60_000)

  it('opening unencrypted storage with a key fails instead of corrupting it', async () => {
    const name = uniqueName('plain-then-key')
    const first = await openDb(name)
    await writeCanary(first.db)
    await first.close()

    await expect(openDb(name, nacl.randomBytes(32))).rejects.toBeInstanceOf(StorageKeyError)

    const again = await openDb(name)
    expect((await again.db.query(`SELECT count(*)::int AS n FROM ${TABLE_CANARY}`)).rows).toEqual([{ n: 1 }])
    await again.close()
  }, 60_000)

  it('a corrupted stored page is detected when the database is opened', async () => {
    const name = uniqueName('tamper')
    const key = nacl.randomBytes(32)
    const first = await openDb(name, key)
    await writeCanary(first.db)
    await first.close()

    const records = await dumpIndexedDB(storageDatabaseName(name))
    const victim = records.find((r) => Array.isArray(r.key) && String((r.key as unknown[])[0]).includes('/base/'))!
    const bytes = new Uint8Array(victim.value as ArrayBuffer).slice()
    bytes[bytes.length >> 1] ^= 0xff
    await putRaw(storageDatabaseName(name), victim.store, victim.key, bytes)

    await expect(openDb(name, key)).rejects.toThrow(/failed authentication/)
  }, 60_000)
})
