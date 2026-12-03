#!/usr/bin/env node
/**
 * Real-browser tests for the local database (tomefs storage).
 *
 * Drives Chromium with Playwright against the built harness in
 * dist-browser-test/. The files are served by request interception, so no
 * server is started. Every scenario runs in both persistence modes:
 *
 *   worker   — cross-origin isolated page: PGlite in a worker, storage
 *              through the SharedArrayBuffer bridge
 *   preload  — page without isolation: PGlite on the main thread
 *
 * Usage:
 *   npm run test:browser          (builds the harness, then runs this)
 *   node tests/browser/run.mjs [--mode worker|preload] [--filter text]
 *
 * Requires Playwright with Chromium (`npx playwright install chromium`).
 */
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// require() rather than import so a globally installed Playwright is found
// through NODE_PATH as well as a local one.
const { chromium } = createRequire(import.meta.url)('playwright')

const DIST = join(dirname(fileURLToPath(import.meta.url)), '../../dist-browser-test')
// localhost is a secure context (needed for cross-origin isolation and Web
// Locks). Nothing listens on this port: every request is intercepted.
const ORIGIN = 'http://localhost:4173'
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
}
const KEY = Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff)
const OTHER_KEY = Array.from({ length: 32 }, (_, i) => (i * 5 + 1) & 0xff)

const args = process.argv.slice(2)
const argOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const onlyMode = argOf('--mode')
const filter = argOf('--filter')

function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`)
}
function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`)
}

/** A browser context whose pages are (or are not) cross-origin isolated. */
async function newContext(browser, isolated) {
  const context = await browser.newContext()
  await context.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname
    const file = join(DIST, normalize(path === '/' ? '/index.html' : path))
    if (!file.startsWith(DIST)) return route.fulfill({ status: 403 })
    try {
      const headers = { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }
      if (isolated) {
        headers['Cross-Origin-Opener-Policy'] = 'same-origin'
        headers['Cross-Origin-Embedder-Policy'] = 'require-corp'
      }
      await route.fulfill({ status: 200, headers, body: await readFile(file) })
    } catch {
      await route.fulfill({ status: 404 })
    }
  })
  return context
}

async function openPage(context) {
  const page = await context.newPage()
  page.on('pageerror', (err) => console.log(`      [pageerror] ${err.message}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log(`      [console.error] ${msg.text().slice(0, 300)}`)
  })
  await page.goto(`${ORIGIN}/`)
  await page.waitForFunction(() => document.title === 'ready')
  return page
}

// ── Helpers that run inside the page ──────────────────────────────────

const open = (page, dbName, key) =>
  page.evaluate(
    async ([dbName, key]) => {
      const db = await window.scribeDb.getPGlite(dbName, key ? new Uint8Array(key) : undefined)
      window.db = db
      return window.scribeDb.getPersistenceMode()
    },
    [dbName, key],
  )

/** Like open(), but returns the error's name instead of throwing. */
const tryOpen = (page, dbName, key) =>
  page.evaluate(
    async ([dbName, key]) => {
      try {
        window.db = await window.scribeDb.getPGlite(dbName, key ? new Uint8Array(key) : undefined)
        return 'ok'
      } catch (err) {
        return err?.name ?? String(err)
      }
    },
    [dbName, key],
  )

const exec = (page, sql) => page.evaluate((sql) => window.db.exec(sql).then(() => null), sql)
const rows = (page, sql, params) =>
  page.evaluate(([sql, params]) => window.db.query(sql, params).then((r) => r.rows), [sql, params ?? []])
const close = (page) => page.evaluate(() => window.scribeDb.closePGlite())

/**
 * Preload mode persists in the background after each query, so a tab killed
 * straight after a query may not keep it. Where a scenario needs its setup
 * to be on disk before the kill, wait for background persistence here.
 * Worker mode persists before a query returns and needs no wait.
 */
async function settle(page, mode) {
  if (mode !== 'preload') return
  await page.evaluate(() => window.db.fs?.syncToFs?.())
  await page.waitForTimeout(1500)
}

let dbCounter = 0
const freshName = (label) => `bt-${label}-${Date.now().toString(36)}-${dbCounter++}`

// ── Scenarios ─────────────────────────────────────────────────────────

const scenarios = [
  {
    name: 'selects the expected mode and runs Postgres with fsync on',
    async run({ context, mode }) {
      const page = await openPage(context)
      const isolated = await page.evaluate(() => window.scribeDb.crossOriginIsolated())
      assertEqual(isolated, mode === 'worker', 'crossOriginIsolated')
      assertEqual(await open(page, freshName('mode')), mode, 'persistence mode')
      assertEqual(
        await rows(page, `SELECT name, setting FROM pg_settings WHERE name IN ('fsync','wal_sync_method') ORDER BY 1`),
        [{ name: 'fsync', setting: 'on' }, { name: 'wal_sync_method', setting: 'fsync' }],
        'durability settings',
      )
      const version = (await rows(page, 'SELECT version() AS v'))[0].v
      assert(/PostgreSQL 19/.test(version), `unexpected version ${version}`)
      await close(page)
    },
  },
  {
    name: 'data persists across close, page reload and reopen',
    async run({ context }) {
      const name = freshName('persist')
      let page = await openPage(context)
      await open(page, name)
      await exec(page, `CREATE TABLE notes (id INT PRIMARY KEY, body TEXT NOT NULL)`)
      await rows(page, `INSERT INTO notes SELECT g, repeat(md5(g::text), 10) FROM generate_series(1, 5000) g`)
      await close(page)
      await page.close()

      page = await openPage(context)
      await open(page, name)
      assertEqual(await rows(page, `SELECT count(*)::int n, sum(id)::int s FROM notes`), [{ n: 5000, s: 12502500 }], 'after reopen')
      await rows(page, `DELETE FROM notes WHERE id > 100`)
      await page.reload()
      await page.waitForFunction(() => document.title === 'ready')
      await open(page, name)
      const n = (await rows(page, `SELECT count(*)::int n FROM notes`))[0].n
      // Preload mode persists in the background, so a reload straight after
      // a write may or may not include it; both states are consistent.
      assert(n === 100 || n === 5000, `row count after reload: ${n}`)
      await close(page)
    },
  },
  {
    name: 'encryption: canary absent from raw IndexedDB; present without a key',
    async run({ context }) {
      const page = await openPage(context)
      const canary = 'CANARY_e8f2a9b7c3d1'

      const plain = freshName('plain')
      await open(page, plain)
      await exec(page, `CREATE TABLE canary_tbl_plain (body TEXT)`)
      await rows(page, `INSERT INTO canary_tbl_plain VALUES ($1)`, [canary])
      await close(page)
      const plainScan = await page.evaluate(([n, c]) => window.scribeDb.rawStorageContains(n, c), [plain, canary])
      assert(plainScan.records > 100, `plain storage has ${plainScan.records} records`)
      assertEqual(plainScan.found, true, 'canary visible without encryption (scan sanity check)')

      const encrypted = freshName('encrypted')
      await open(page, encrypted, KEY)
      await exec(page, `CREATE TABLE canary_tbl_secret (body TEXT)`)
      await rows(page, `INSERT INTO canary_tbl_secret VALUES ($1)`, [canary])
      await rows(page, `INSERT INTO canary_tbl_secret SELECT $1 || g FROM generate_series(1, 2000) g`, [canary])
      await close(page)
      for (const needle of [canary, 'canary_tbl_secret']) {
        const scan = await page.evaluate(([n, c]) => window.scribeDb.rawStorageContains(n, c), [encrypted, needle])
        assert(scan.records > 100, `encrypted storage has ${scan.records} records`)
        assertEqual(scan.found, false, `"${needle}" visible in encrypted storage`)
      }

      await open(page, encrypted, KEY)
      assertEqual(await rows(page, `SELECT count(*)::int n FROM canary_tbl_secret`), [{ n: 2001 }], 'encrypted reopen')
      await close(page)
    },
  },
  {
    name: 'wrong key is rejected, leaves data intact, and the right key still works',
    async run({ context }) {
      const name = freshName('wrongkey')
      const page = await openPage(context)
      await open(page, name, KEY)
      await exec(page, `CREATE TABLE t (id INT); INSERT INTO t VALUES (1), (2), (3)`)
      await close(page)

      assertEqual(await tryOpen(page, name, OTHER_KEY), 'StorageKeyError', 'wrong key')
      assertEqual(await tryOpen(page, name, OTHER_KEY), 'StorageKeyError', 'wrong key, second attempt')
      assertEqual(await tryOpen(page, name, KEY), 'ok', 'right key after failures')
      assertEqual(await rows(page, `SELECT count(*)::int n FROM t`), [{ n: 3 }], 'data intact')
      await close(page)

      // Unencrypted storage must not be opened (and re-keyed) as encrypted.
      const plain = freshName('plain-then-key')
      await open(page, plain)
      await exec(page, `CREATE TABLE t (id INT); INSERT INTO t VALUES (1)`)
      await close(page)
      assertEqual(await tryOpen(page, plain, KEY), 'StorageKeyError', 'key on unencrypted storage')
      assertEqual(await tryOpen(page, plain, undefined), 'ok', 'plain reopen')
      assertEqual(await rows(page, `SELECT count(*)::int n FROM t`), [{ n: 1 }], 'plain data intact')
      await close(page)
    },
  },
  {
    name: 'killed tab: committed queries survive, database stays consistent',
    async run({ context, mode }) {
      const name = freshName('kill')
      let page = await openPage(context)
      await open(page, name, KEY)
      await exec(page, `CREATE TABLE log (id SERIAL PRIMARY KEY, batch INT NOT NULL, body TEXT NOT NULL); CREATE INDEX log_body ON log (body)`)
      await settle(page, mode)
      const BATCHES = 40
      for (let b = 0; b < BATCHES; b++) {
        await rows(page, `INSERT INTO log (batch, body) SELECT $1::int, md5(g::text || $1::text) FROM generate_series(1, 50) g`, [b])
      }
      // Kill the tab: no close(), no flush, no unload handlers we control.
      await page.close({ runBeforeUnload: false })

      page = await openPage(context)
      await open(page, name, KEY)
      const [{ n, batches, partial }] = await rows(
        page,
        `SELECT count(*)::int n, count(DISTINCT batch)::int batches,
                (SELECT count(*)::int FROM (SELECT batch FROM log GROUP BY batch HAVING count(*) <> 50) x) partial
         FROM log`,
      )
      assertEqual(partial, 0, 'batches are all-or-nothing')
      assertEqual(n, batches * 50, 'row count matches whole batches')
      if (mode === 'worker') {
        // Each query is flushed before it returns.
        assertEqual(batches, BATCHES, 'every acknowledged batch is durable')
      } else {
        // Background persistence: the tail may be missing, never the middle.
        assert(batches >= 0 && batches <= BATCHES, `batches recovered: ${batches}`)
        const maxBatch = (await rows(page, `SELECT max(batch)::int m FROM log`))[0].m
        assertEqual(maxBatch, batches === 0 ? null : batches - 1, 'recovered batches form a prefix')
      }
      await exec(page, `SET enable_seqscan = off`)
      assertEqual((await rows(page, `SELECT count(*)::int n FROM log WHERE body >= ''`))[0].n, n, 'index agrees with heap')
      await exec(page, `RESET enable_seqscan`)
      await rows(page, `INSERT INTO log (batch, body) VALUES (-1, 'after recovery')`)
      await exec(page, `VACUUM log`)
      await close(page)
      return mode === 'worker' ? undefined : `recovered ${batches}/${BATCHES} batches`
    },
  },
  {
    name: 'killed tab during a large uncommitted transaction: nothing of it is visible',
    async run({ context, mode }) {
      const name = freshName('kill-tx')
      let page = await openPage(context)
      await open(page, name, KEY)
      await exec(page, `CREATE TABLE t (id INT PRIMARY KEY, body TEXT NOT NULL); CREATE INDEX t_body ON t (body)`)
      await rows(page, `INSERT INTO t SELECT g, md5(g::text) FROM generate_series(1, 1000) g`)
      await settle(page, mode)
      // Start a transaction that writes ~100 MB (more than the page cache)
      // and never commits.
      await page.evaluate(() => {
        window.hung = window.db.transaction(async (tx) => {
          await tx.query(`INSERT INTO t SELECT g, repeat(md5(g::text), 30) FROM generate_series(100000, 200000) g`)
          await tx.query(`UPDATE t SET body = body || 'x' WHERE id <= 1000`)
          window.midTransaction = true
          await new Promise(() => {})
        })
        window.hung.catch(() => {})
      })
      await page.waitForFunction(() => window.midTransaction === true, null, { timeout: 180_000 })
      await page.close({ runBeforeUnload: false })

      page = await openPage(context)
      await open(page, name, KEY)
      assertEqual(
        await rows(page, `SELECT count(*)::int n, count(*) FILTER (WHERE body LIKE '%x')::int changed FROM t`),
        [{ n: 1000, changed: 0 }],
        'only committed rows visible',
      )
      await exec(page, `SET enable_seqscan = off`)
      assertEqual(await rows(page, `SELECT count(*)::int n FROM t WHERE body >= ''`), [{ n: 1000 }], 'index agrees with heap')
      await exec(page, `RESET enable_seqscan`)
      await rows(page, `INSERT INTO t VALUES (5000000, 'after recovery')`)
      await exec(page, `VACUUM t`)
      await close(page)
    },
  },
  {
    name: 'killed tab during CHECKPOINT and VACUUM: database recovers',
    async run({ context, mode }) {
      const name = freshName('kill-checkpoint')
      let page = await openPage(context)
      await open(page, name)
      await exec(page, `CREATE TABLE t (id INT PRIMARY KEY, body TEXT NOT NULL); CREATE INDEX t_body ON t (body)`)
      await rows(page, `INSERT INTO t SELECT g, repeat(md5(g::text), 20) FROM generate_series(1, 60000) g`)
      await settle(page, mode)
      for (let round = 0; round < 3; round++) {
        await rows(page, `UPDATE t SET body = md5(body) || repeat('y', 300) WHERE id % 3 = $1`, [round])
        // Fire maintenance and kill the tab while it is running.
        await page.evaluate((round) => {
          window.db.exec(round === 1 ? 'VACUUM t' : 'CHECKPOINT').catch(() => {})
        }, round)
        await page.waitForTimeout(15 + round * 40)
        await page.close({ runBeforeUnload: false })

        page = await openPage(context)
        await open(page, name)
        assertEqual(await rows(page, `SELECT count(*)::int n FROM t`), [{ n: 60000 }], `round ${round}: heap count`)
        await exec(page, `SET enable_seqscan = off`)
        assertEqual(await rows(page, `SELECT count(*)::int n FROM t WHERE id > 0`), [{ n: 60000 }], `round ${round}: pk index`)
        assertEqual(await rows(page, `SELECT count(*)::int n FROM t WHERE body >= ''`), [{ n: 60000 }], `round ${round}: body index`)
        await exec(page, `RESET enable_seqscan`)
      }
      await close(page)
    },
  },
  {
    name: 'two tabs on one database',
    async run({ context, mode }) {
      const name = freshName('tabs')
      const first = await openPage(context)
      await open(first, name, KEY)
      await exec(first, `CREATE TABLE t (id INT PRIMARY KEY, who TEXT)`)
      await rows(first, `INSERT INTO t VALUES (1, 'first')`)

      const second = await openPage(context)
      if (mode === 'preload') {
        // Two independent Postgres instances on one storage would corrupt
        // it, so the second tab must be refused.
        assertEqual(await tryOpen(second, name, KEY), 'DatabaseInUseError', 'second tab')
        await close(first)
        assertEqual(await tryOpen(second, name, KEY), 'ok', 'second tab after first closed')
        assertEqual(await rows(second, `SELECT who FROM t ORDER BY id`), [{ who: 'first' }], 'data from first tab')
        await close(second)
        return 'second tab refused while first holds the database'
      }

      // Worker mode: both tabs talk to the single leader instance.
      await open(second, name, KEY)
      assertEqual(await rows(second, `SELECT who FROM t ORDER BY id`), [{ who: 'first' }], 'second sees first')
      await rows(second, `INSERT INTO t VALUES (2, 'second')`)
      assertEqual(await rows(first, `SELECT who FROM t ORDER BY id`), [{ who: 'first' }, { who: 'second' }], 'first sees second')
      assertEqual(await tryOpen(await openPage(context), name, OTHER_KEY), 'StorageKeyError', 'third tab with wrong key')

      // Kill the leader tab; the follower must take over with all data.
      await first.close({ runBeforeUnload: false })
      await second.waitForFunction(() => window.db.isLeader === true, null, { timeout: 60_000 })
      let recovered
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          recovered = await rows(second, `SELECT who FROM t ORDER BY id`)
          break
        } catch (err) {
          // Queries in flight during the hand-over fail with LeaderChangedError.
          await second.waitForTimeout(250)
        }
      }
      assertEqual(recovered, [{ who: 'first' }, { who: 'second' }], 'after leader hand-over')
      await rows(second, `INSERT INTO t VALUES (3, 'second-as-leader')`)
      await close(second)
    },
  },
  {
    name: 'wipeDatabase removes current and legacy storage; legacy cleanup spares current data',
    async run({ context }) {
      const name = freshName('wipe')
      const page = await openPage(context)
      await page.evaluate((n) => window.scribeDb.createRawDatabase(`/pglite/${n}`), name)
      await page.evaluate((n) => window.scribeDb.createRawDatabase(`/pglite/${n}-encrypted`), name)
      await open(page, name)
      await exec(page, `CREATE TABLE t (id INT)`)

      await page.evaluate((n) => window.scribeDb.deleteLegacyDatabases([n, `${n}-encrypted`]), name)
      let dbs = (await page.evaluate(() => window.scribeDb.listDatabases())).filter((d) => d.includes(name))
      assertEqual(dbs, [`tributary-tomefs:${name}`], 'after legacy cleanup')
      assertEqual(await rows(page, `SELECT count(*)::int n FROM t`), [{ n: 0 }], 'open database unaffected')

      await page.evaluate((n) => window.scribeDb.wipeDatabase(n), name)
      dbs = (await page.evaluate(() => window.scribeDb.listDatabases())).filter((d) => d.includes(name))
      assertEqual(dbs, [], 'after wipe')

      // And the name is usable again, starting empty.
      await open(page, name)
      assertEqual(await rows(page, `SELECT count(*)::int n FROM pg_tables WHERE tablename = 't'`), [{ n: 0 }], 'fresh after wipe')
      await close(page)
    },
  },
  {
    name: 'throughput: single-row inserts and a bulk load',
    async run({ context }) {
      const page = await openPage(context)
      await open(page, freshName('perf'), KEY)
      await exec(page, `CREATE TABLE t (id SERIAL PRIMARY KEY, body TEXT NOT NULL)`)
      const result = await page.evaluate(async () => {
        const t0 = performance.now()
        for (let i = 0; i < 300; i++) {
          await window.db.query(`INSERT INTO t (body) VALUES ($1)`, [`row ${i} ` + 'x'.repeat(200)])
        }
        const t1 = performance.now()
        await window.db.query(`INSERT INTO t (body) SELECT repeat(md5(g::text), 30) FROM generate_series(1, 30000) g`)
        const t2 = performance.now()
        const r = await window.db.query(`SELECT count(*)::int n, pg_database_size(current_database())::int bytes FROM t`)
        const t3 = performance.now()
        return { insertMs: (t1 - t0) / 300, bulkMs: t2 - t1, scanMs: t3 - t2, ...r.rows[0] }
      })
      assertEqual(result.n, 30300, 'row count')
      await close(page)
      return `${result.insertMs.toFixed(1)} ms per single-row insert; bulk 30k rows ${Math.round(result.bulkMs)} ms; ` +
        `full scan ${Math.round(result.scanMs)} ms; database ${(result.bytes / 1e6).toFixed(0)} MB`
    },
  },
]

// ── Runner ────────────────────────────────────────────────────────────

const browser = await chromium.launch()
let failed = 0
let passed = 0
for (const mode of ['worker', 'preload']) {
  if (onlyMode && onlyMode !== mode) continue
  console.log(`\n${mode} mode`)
  for (const scenario of scenarios) {
    if (filter && !scenario.name.includes(filter)) continue
    const context = await newContext(browser, mode === 'worker')
    const started = Date.now()
    try {
      const note = await scenario.run({ context, mode })
      passed++
      console.log(`  ✓ ${scenario.name} (${Date.now() - started} ms)${note ? `\n      ${note}` : ''}`)
    } catch (err) {
      failed++
      console.log(`  ✗ ${scenario.name} (${Date.now() - started} ms)\n      ${String(err?.message ?? err).split('\n')[0]}`)
    } finally {
      await context.close().catch(() => {})
    }
  }
}
await browser.close()
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
