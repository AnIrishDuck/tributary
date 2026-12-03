/**
 * PGlite on tomefs storage (preload mode over fake IndexedDB): persistence
 * across reopen, behaviour after an unclean shutdown, and correctness when
 * the page cache is much smaller than the database.
 */
import { describe, it, expect, afterEach } from 'vitest'
import 'fake-indexeddb/auto'
import { PGlite } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import {
  createPreloadedPGliteFs,
  crashSafeStartParams,
  storageDatabaseName,
  createTestServer,
  TributaryClient,
} from '../src/index'
import type { PGliteStorage } from '../src/index'
import { deleteAllDatabases } from './idbTestUtils'

afterEach(deleteAllDatabases)

let counter = 0
const uniqueName = (label: string) => `tomefs-${label}-${process.pid}-${counter++}`

interface Opened {
  db: PGlite
  storage: PGliteStorage
  close(): Promise<void>
}

async function openDb(dbName: string, options?: { encryptionKey?: Uint8Array; maxPages?: number }): Promise<Opened> {
  const storage = await createPreloadedPGliteFs({ dbName, ...options })
  const db = new PGlite({ fs: storage.fs, startParams: crashSafeStartParams() })
  await db.waitReady
  return {
    db,
    storage,
    async close() {
      await db.close()
      storage.dispose()
    },
  }
}

function deleteDatabase(name: string): Promise<'deleted' | 'blocked'> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name)
    req.onsuccess = () => resolve('deleted')
    req.onblocked = () => resolve('blocked')
    req.onerror = () => reject(req.error)
  })
}

const VARIANTS: Array<{ label: string; key: () => Uint8Array | undefined }> = [
  { label: 'plain', key: () => undefined },
  { label: 'encrypted', key: () => nacl.randomBytes(32) },
]

for (const variant of VARIANTS) {
  describe(`tomefs storage (${variant.label})`, () => {
    it('runs Postgres with fsync on', async () => {
      const { db, close } = await openDb(uniqueName('params'), { encryptionKey: variant.key() })
      const rows = (
        await db.query<{ name: string; setting: string }>(
          `SELECT name, setting FROM pg_settings WHERE name IN ('fsync', 'wal_sync_method') ORDER BY name`
        )
      ).rows
      expect(rows).toEqual([
        { name: 'fsync', setting: 'on' },
        { name: 'wal_sync_method', setting: 'fsync' },
      ])
      await close()
    }, 60_000)

    it('persists data across close and reopen', async () => {
      const name = uniqueName('reopen')
      const encryptionKey = variant.key()

      const first = await openDb(name, { encryptionKey })
      await first.db.exec(`CREATE TABLE items (id INT PRIMARY KEY, body TEXT NOT NULL)`)
      await first.db.query(
        `INSERT INTO items SELECT g, repeat(md5(g::text), 8) FROM generate_series(1, 2000) g`
      )
      await first.close()

      const second = await openDb(name, { encryptionKey })
      const result = await second.db.query<{ n: number; sum: string }>(
        `SELECT count(*)::int AS n, sum(id)::text AS sum FROM items`
      )
      expect(result.rows).toEqual([{ n: 2000, sum: '2001000' }])
      // Still writable, and the write survives another cycle.
      await second.db.query(`DELETE FROM items WHERE id % 2 = 0`)
      await second.close()

      const third = await openDb(name, { encryptionKey })
      expect((await third.db.query(`SELECT count(*)::int AS n FROM items`)).rows).toEqual([{ n: 1000 }])
      await third.close()
    }, 120_000)

    it('keeps every committed query after an unclean shutdown', async () => {
      const name = uniqueName('crash')
      const encryptionKey = variant.key()

      const first = await openDb(name, { encryptionKey, maxPages: 64 })
      await first.db.exec(`CREATE TABLE log (id SERIAL PRIMARY KEY, body TEXT NOT NULL)`)
      for (let i = 0; i < 25; i++) {
        await first.db.query(`INSERT INTO log (body) SELECT repeat($1, 50) FROM generate_series(1, 40)`, [
          `entry-${i}-`,
        ])
      }
      await first.db.query(`UPDATE log SET body = body || '!' WHERE id % 3 = 0`)
      // Simulate a killed tab: no close(), no final sync. Only release the
      // IndexedDB handle so the "next session" can open it.
      first.storage.dispose()

      const second = await openDb(name, { encryptionKey })
      const rows = (
        await second.db.query<{ n: number; bang: number }>(
          `SELECT count(*)::int AS n, count(*) FILTER (WHERE body LIKE '%!')::int AS bang FROM log`
        )
      ).rows
      expect(rows).toEqual([{ n: 1000, bang: 333 }])
      await second.db.query(`INSERT INTO log (body) VALUES ('after-recovery')`)
      await second.close()
    }, 120_000)

    it('discards an uncommitted transaction after an unclean shutdown', async () => {
      const name = uniqueName('crash-tx')
      const encryptionKey = variant.key()

      const first = await openDb(name, { encryptionKey, maxPages: 32 })
      await first.db.exec(`CREATE TABLE t (id INT PRIMARY KEY, body TEXT NOT NULL); CREATE INDEX t_body ON t (body)`)
      await first.db.query(`INSERT INTO t SELECT g, md5(g::text) FROM generate_series(1, 500) g`)

      // A large transaction that never commits. The session ends inside it.
      let reached = false
      const hung = first.db.transaction(async (tx) => {
        await tx.query(`INSERT INTO t SELECT g, repeat(md5(g::text), 20) FROM generate_series(1000, 9000) g`)
        await tx.query(`UPDATE t SET body = body || 'x' WHERE id <= 500`)
        reached = true
        await new Promise(() => {}) // never resolves: the "tab" dies here
      })
      hung.catch(() => {})
      while (!reached) await new Promise((r) => setTimeout(r, 20))
      // Persist whatever the filesystem holds mid-transaction, as periodic
      // background syncs would, then abandon the instance.
      await first.storage.fs.syncToFs()
      first.storage.dispose()

      const second = await openDb(name, { encryptionKey })
      const rows = (
        await second.db.query<{ n: number; changed: number }>(
          `SELECT count(*)::int AS n, count(*) FILTER (WHERE body LIKE '%x')::int AS changed FROM t`
        )
      ).rows
      expect(rows).toEqual([{ n: 500, changed: 0 }])
      // Index and heap agree.
      await second.db.exec(`SET enable_seqscan = off`)
      expect((await second.db.query(`SELECT count(*)::int AS n FROM t WHERE body >= ''`)).rows).toEqual([{ n: 500 }])
      await second.close()
    }, 120_000)

    it('gives correct results when the cache is far smaller than the data', async () => {
      const name = uniqueName('pressure')
      const encryptionKey = variant.key()
      // 16 pages = 128 KB of cache for a multi-megabyte table.
      const first = await openDb(name, { encryptionKey, maxPages: 16 })
      await first.db.exec(`CREATE TABLE big (id INT PRIMARY KEY, k TEXT NOT NULL, pad TEXT NOT NULL); CREATE INDEX big_k ON big (k)`)
      await first.db.query(
        `INSERT INTO big SELECT g, md5(g::text), repeat(md5((g * 31)::text), 12) FROM generate_series(1, 6000) g`
      )
      await first.db.query(`UPDATE big SET k = md5(k) WHERE id % 4 = 0`)
      await first.db.query(`DELETE FROM big WHERE id % 10 = 0`)
      await first.db.exec(`VACUUM big`)
      const expected = (
        await first.db.query(`SELECT count(*)::int AS n, sum(hashtext(k || pad)::bigint)::text AS h FROM big`)
      ).rows
      expect(first.storage.fs.pageCache.getStats().evictions).toBeGreaterThan(1000)
      await first.close()

      const second = await openDb(name, { encryptionKey, maxPages: 16 })
      expect(
        (await second.db.query(`SELECT count(*)::int AS n, sum(hashtext(k || pad)::bigint)::text AS h FROM big`)).rows
      ).toEqual(expected)
      await second.db.exec(`SET enable_seqscan = off`)
      expect((await second.db.query(`SELECT count(*)::int AS n FROM big WHERE k >= ''`)).rows).toEqual([
        { n: expected[0].n },
      ])
      await second.close()
    }, 180_000)

    it('releases IndexedDB on dispose so the database can be deleted', async () => {
      const name = uniqueName('delete')
      const opened = await openDb(name, { encryptionKey: variant.key() })
      await opened.db.exec(`CREATE TABLE t (id INT)`)

      await opened.db.close()
      expect(await deleteDatabase(storageDatabaseName(name))).toBe('blocked')
      opened.storage.dispose()
      // The blocked request completes once the connection closes.
      await new Promise((r) => setTimeout(r, 50))

      // A fresh open sees an empty database.
      const fresh = await openDb(name, { encryptionKey: variant.key() })
      expect(
        (await fresh.db.query(`SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 't'`)).rows
      ).toEqual([{ n: 0 }])
      await fresh.close()
    }, 120_000)

    it('a TributaryClient resumes from its persisted sync position', async () => {
      const name = uniqueName('client')
      const encryptionKey = variant.key()
      const server = createTestServer()
      const keyPair = nacl.sign.keyPair()

      const first = await openDb(name, { encryptionKey })
      const client1 = new TributaryClient({ server, db: first.db })
      const stream1 = await client1.addWriteKey('app', keyPair.secretKey)
      await stream1.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)`)
      for (let i = 0; i < 20; i++) {
        await stream1.query(`INSERT INTO notes (id, body) VALUES ($1, $2)`, [`n${i}`, `body ${i}`])
      }
      await first.close()

      const second = await openDb(name, { encryptionKey })
      const client2 = new TributaryClient({ server, db: second.db })
      const stream2 = await client2.addWriteKey('app', keyPair.secretKey)
      // The persisted sync position already covers every blob on the server.
      const status = await stream2.sync(100)
      expect(status.error).toBeUndefined()
      expect(status.complete()).toBe(true)
      expect(status.currentIndex).toBe(status.finalIndex)
      const rows = (await stream2.query(`SELECT count(*)::int AS n FROM notes`)).rows
      expect(rows).toEqual([{ n: 20 }])
      // And it can keep writing on top of the persisted state.
      await stream2.query(`INSERT INTO notes (id, body) VALUES ('n20', 'after reopen')`)
      await second.close()
    }, 120_000)
  })
}
