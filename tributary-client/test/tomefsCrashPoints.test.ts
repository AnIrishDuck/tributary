/**
 * Crash-point tests for preload mode: IndexedDB "loses power" after its Nth
 * write transaction, at points spread across a workload that makes Postgres
 * create, rename, truncate and delete files (bulk loads, checkpoints,
 * VACUUM FULL, DROP TABLE). Whatever IndexedDB holds at that moment must
 * open again and be consistent.
 *
 * This is what a closed tab looks like to storage: the last write
 * transaction either committed or did not, and nothing after it happened.
 */
import { describe, it, expect, afterEach } from 'vitest'
import 'fake-indexeddb/auto'
import { PGlite } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import { createPreloadedPGliteFs, crashSafeStartParams, storageDatabaseName } from '../src/index'

let counter = 0
const uniqueName = (label: string) => `crashpoint-${label}-${process.pid}-${counter++}`

/**
 * Power switch for one IndexedDB database. Counts its readwrite
 * transactions; once `crashAfter` of them have been opened, every further
 * one is refused. (Opened ones run to completion: a transaction that was
 * issued in full before the tab died still commits.)
 */
const power = { dbName: '', writes: 0, crashAfter: Infinity }
const realTransaction = IDBDatabase.prototype.transaction
IDBDatabase.prototype.transaction = function (this: IDBDatabase, stores: any, mode?: IDBTransactionMode, options?: any) {
  if (mode === 'readwrite' && this.name === power.dbName) {
    if (power.writes >= power.crashAfter) throw new Error('power lost')
    power.writes++
  }
  return realTransaction.call(this, stores, mode, options)
} as typeof realTransaction

afterEach(() => {
  power.dbName = ''
  power.writes = 0
  power.crashAfter = Infinity
})

/** Free the fake IndexedDB's copy of a finished database. */
function drop(dbName: string): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(storageDatabaseName(dbName))
    request.onsuccess = request.onerror = request.onblocked = () => resolve()
  })
}

async function open(dbName: string, encryptionKey?: Uint8Array) {
  const storage = await createPreloadedPGliteFs({ dbName, encryptionKey, maxPages: 48 })
  const db = new PGlite({ fs: storage.fs, startParams: crashSafeStartParams() })
  await db.waitReady
  return { db, storage }
}

const ACCOUNTS = 200
const TOTAL = ACCOUNTS * 1000

async function setup(db: PGlite) {
  await db.exec(`
    CREATE TABLE account (id INT PRIMARY KEY, balance INT NOT NULL, pad TEXT NOT NULL);
    CREATE INDEX account_balance ON account (balance);
    INSERT INTO account SELECT g, 1000, repeat('p', 200) FROM generate_series(1, ${ACCOUNTS}) g;
    CREATE TABLE step (n INT PRIMARY KEY);
  `)
}

/** Every statement keeps sum(balance) constant and records its step number atomically. */
async function workload(db: PGlite) {
  let n = 0
  const step = () => `INSERT INTO step VALUES (${n++});`
  for (let round = 0; round < 4; round++) {
    await db.exec(`BEGIN;
      UPDATE account SET balance = balance - 7 WHERE id % 2 = 0;
      UPDATE account SET balance = balance + 7 WHERE id % 2 = 1;
      ${step()} COMMIT;`)
    await db.exec(`CREATE TABLE scratch_${round} AS SELECT g, repeat(md5(g::text), 40) body FROM generate_series(1, 3000) g`)
    await db.exec(`CHECKPOINT`)
    await db.transaction(async (tx) => {
      await tx.exec(`UPDATE account SET balance = balance + id, pad = pad || 'q' WHERE id <= ${ACCOUNTS / 2}`)
      await tx.exec(`UPDATE account SET balance = balance - (id - ${ACCOUNTS / 2}) WHERE id > ${ACCOUNTS / 2}`)
      await tx.exec(step())
    })
    await db.exec(`VACUUM FULL account`)
    await db.exec(`DROP TABLE scratch_${round}`)
    await db.exec(`CHECKPOINT`)
  }
  return n
}

async function verify(db: PGlite, maxSteps: number) {
  const [{ total, n }] = (await db.query<{ total: number; n: number }>(
    `SELECT sum(balance)::int total, count(*)::int n FROM account`
  )).rows
  expect(n).toBe(ACCOUNTS)
  expect(total).toBe(TOTAL)
  // Steps form a prefix: nothing in the middle is missing.
  const [{ steps, max }] = (await db.query<{ steps: number; max: number | null }>(
    `SELECT count(*)::int steps, max(n)::int max FROM step`
  )).rows
  expect(steps).toBeLessThanOrEqual(maxSteps)
  expect(max).toBe(steps === 0 ? null : steps - 1)
  // Index and heap agree.
  await db.exec(`SET enable_seqscan = off`)
  const [{ viaIndex }] = (await db.query<{ viaIndex: number }>(
    `SELECT count(*)::int "viaIndex" FROM account WHERE balance > -1000000`
  )).rows
  await db.exec(`RESET enable_seqscan`)
  expect(viaIndex).toBe(ACCOUNTS)
  // The recovered database accepts writes and maintenance.
  await db.exec(`UPDATE account SET pad = 'after recovery' WHERE id = 1`)
  await db.exec(`VACUUM account`)
  await db.exec(`CHECKPOINT`)
  return steps
}

const variants = [
  { label: 'unencrypted', key: () => undefined as Uint8Array | undefined },
  { label: 'encrypted', key: () => nacl.randomBytes(32) as Uint8Array | undefined },
]

for (const variant of variants) {
  describe(`preload mode crash points (${variant.label})`, () => {
    it('recovers from power loss after any write transaction', async () => {
      // Dry run: how many write transactions does the workload issue?
      const dryName = uniqueName('dry')
      const dry = await open(dryName, variant.key())
      await setup(dry.db)
      power.dbName = storageDatabaseName(dryName)
      power.writes = 0
      const steps = await workload(dry.db)
      const totalWrites = power.writes
      power.dbName = ''
      await dry.db.close()
      dry.storage.dispose()
      await drop(dryName)
      expect(totalWrites).toBeGreaterThan(20)

      const POINTS = 6
      const recovered: number[] = []
      for (let i = 0; i < POINTS; i++) {
        const crashAfter = 1 + Math.floor((i * (totalWrites - 1)) / (POINTS - 1))
        const name = uniqueName(`p${crashAfter}`)
        const encryptionKey = variant.key()
        const first = await open(name, encryptionKey)
        await setup(first.db)

        power.dbName = storageDatabaseName(name)
        power.writes = 0
        power.crashAfter = crashAfter
        await workload(first.db).catch(() => {})
        // Let any in-flight transaction settle, then abandon the instance.
        await new Promise((r) => setTimeout(r, 50))
        first.storage.dispose()
        power.dbName = ''
        power.crashAfter = Infinity

        const second = await open(name, encryptionKey)
        recovered.push(await verify(second.db, steps))
        await second.db.close()
        second.storage.dispose()
        await drop(name)
      }
      // Later crash points keep at least as much as earlier ones.
      expect([...recovered].sort((a, b) => a - b)).toEqual(recovered)
      expect(recovered[recovered.length - 1]).toBeGreaterThan(0)
    }, 600_000)
  })
}
