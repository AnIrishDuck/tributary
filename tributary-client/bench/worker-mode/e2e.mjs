#!/usr/bin/env node
/**
 * Multi-tab end-to-end check of worker mode in a real browser: real Workers,
 * Web Locks, BroadcastChannel and (encrypted) IndexedDB.
 *
 *   node bench/worker-mode/e2e.mjs
 *
 * Run `node bench/worker-mode/run.mjs --runs 0` first if dist/ is missing
 * (this script builds it itself otherwise). No server is started.
 */
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const pgliteDist = path.dirname(require.resolve('@electric-sql/pglite'))
const outdir = path.join(here, 'dist')

execFileSync(process.execPath, [path.join(here, 'run.mjs'), '--runs', '0'], { stdio: 'ignore', env: process.env })

const TYPES = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.data': 'application/octet-stream' }
async function serve(route) {
  const url = new URL(route.request().url())
  if (url.pathname === '/') {
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><script type="module" src="/e2e-page.js"></script>' })
  }
  const file = url.pathname.startsWith('/pglite/')
    ? path.join(pgliteDist, url.pathname.slice('/pglite/'.length))
    : path.join(outdir, url.pathname)
  try {
    await route.fulfill({ contentType: TYPES[path.extname(file)] ?? 'application/octet-stream', body: await readFile(file) })
  } catch {
    await route.fulfill({ status: 404, body: 'not found' })
  }
}

const browser = await chromium.launch()
const context = await browser.newContext()
await context.route('**/*', serve)

async function openTab(label) {
  const page = await context.newPage()
  page.on('pageerror', (e) => console.error(`  [${label} pageerror]`, e.message))
  await page.goto('http://localhost:4173/')
  await page.waitForFunction(() => window.ready)
  const call = (method, ...args) => page.evaluate(([m, a]) => window.api[m](...a), [method, args])
  return { page, call, label }
}
const untilLeader = (tab) => tab.page.waitForFunction(() => window.api.leader()?.self === true, null, { timeout: 30_000 })
const step = (name) => console.log(`✓ ${name}`)

// 1 ── Two tabs, one database ────────────────────────────────────────────
const a = await openTab('A')
await a.call('exec', `CREATE TABLE note (id int primary key, title text)`)
for (let i = 0; i < 50; i++) await a.call('exec', `INSERT INTO note VALUES ($1, $2)`, [i, `note ${i}`])
assert.equal((await a.call('leader')).self, true)

const b = await openTab('B')
assert.deepEqual(await b.call('query', `SELECT count(*)::int AS c FROM note`), [{ c: 50 }])
assert.equal((await b.call('leader')).self, false)
step('second tab reads the first tab\'s data through the leader')

await b.call('exec', `INSERT INTO note VALUES ($1, $2)`, [50, 'from B'])
await a.call('exec', `INSERT INTO note VALUES ($1, $2)`, [51, 'from A'])
assert.deepEqual(await a.call('query', `SELECT count(*)::int AS c FROM note`), [{ c: 52 }])
step('both tabs write to the same stream without sync conflicts')

// 2 ── Cost of being a follower ──────────────────────────────────────────
const leaderReads = await a.call('timeReads', 200)
const followerReads = await b.call('timeReads', 200)
console.log(`  stream read p50: leader tab ${leaderReads.p50} ms, follower tab ${followerReads.p50} ms` +
  ` (${leaderReads.msgsPerRead} message per read from each tab)`)
assert.equal(leaderReads.msgsPerRead, 1)
assert.equal(followerReads.msgsPerRead, 1)

// 3 ── Transactions are serialised across tabs ───────────────────────────
await a.call('localExec', `CREATE TABLE counter (n int)`)
await a.call('localExec', `INSERT INTO counter VALUES (0)`)
await a.call('localExec', `CREATE TABLE scratch (id int)`)
await Promise.all([a.call('bump'), b.call('bump'), a.call('bump'), b.call('bump'), a.call('bump'), b.call('bump')])
assert.deepEqual(await a.call('localQuery', `SELECT n FROM counter`), [{ n: 6 }])
step('interleaved read-modify-write transactions from two tabs do not lose updates')

// 4 ── A tab that dies mid-transaction is rolled back ────────────────────
const c = await openTab('C')
await c.call('hangInTransaction')
await c.page.close()
const t0 = Date.now()
assert.deepEqual(await a.call('localQuery', `SELECT * FROM scratch`), [])
console.log(`  other tabs unblocked ${Date.now() - t0} ms after the tab closed`)
step('closing a tab rolls back its open transaction and releases the database')

// 5 ── Leader hand-over ──────────────────────────────────────────────────
await a.call('localExec', `INSERT INTO scratch VALUES (1)`)
await new Promise((r) => setTimeout(r, 500)) // let the relaxed-durability flush land
const closedAt = Date.now()
await a.page.close() // abrupt: no clean shutdown
await untilLeader(b)
assert.deepEqual(await b.call('query', `SELECT count(*)::int AS c FROM note`), [{ c: 52 }])
assert.deepEqual(await b.call('localQuery', `SELECT id FROM scratch`), [{ id: 1 }])
console.log(`  new leader answering queries ${Date.now() - closedAt} ms after the old leader's tab closed`)
step('surviving tab takes over and reopens the encrypted database from IndexedDB')

// 6 ── Clean close flushes ───────────────────────────────────────────────
await b.call('localExec', `INSERT INTO scratch VALUES (2)`)
await b.call('close') // immediately after the write
await b.page.close()
const d = await openTab('D')
assert.deepEqual(await d.call('localQuery', `SELECT id FROM scratch ORDER BY id`), [{ id: 1 }, { id: 2 }])
assert.equal((await d.call('leader')).self, true)
step('a write made right before a clean close survives into the next session')

await browser.close()
console.log('\nAll worker-mode e2e checks passed.')
