/**
 * Benchmark page. Runs the real TributaryClient / TributaryStream code paths
 * against a FakeServer, with the PGlite instance hosted according to ?mode=.
 *
 *   mode   = main | stock | direct | batch | tributary
 *            (tributary = the shipped worker mode: client, crypto and sync all in the worker)
 *   fs     = mem | idb | enc
 *   phase  = full (default) | seed | warm
 */
import { PGliteWorker } from '@electric-sql/pglite/worker'
import nacl from 'tweetnacl'
import * as base64url from 'urlsafe-base64'
import { TributaryClient } from '../../src/tributaryClient'
import { FakeServer } from '../../src/fakeServer'
import { makeDb } from './makeDb'
import { DirectWorkerDb } from './directWorkerClient'
import { connectTributaryWorker } from '../../src/worker/remote'

const qs = new URLSearchParams(location.search)
const mode = qs.get('mode') ?? 'main'
const fsKind = qs.get('fs') ?? 'mem'
const phase = qs.get('phase') ?? 'full'
const N = Number(qs.get('n') ?? 1) // scale factor
const DB_NAME = 'bench-db'
// Fixed key so the warm phase can decrypt what the seed phase wrote.
const STORAGE_KEY = new Uint8Array(32).fill(7)

// ── Main-thread blocking monitor ─────────────────────────────────────────
// A 4ms timer chain; any gap beyond 50ms counts as time the UI was frozen.
class BlockMonitor {
  private last = performance.now()
  private timer: any
  blocked = 0
  longest = 0
  constructor() {
    const tick = () => {
      const now = performance.now()
      const gap = now - this.last
      if (gap > 50) this.blocked += gap - 50
      if (gap > this.longest) this.longest = gap
      this.last = now
      this.timer = setTimeout(tick, 4)
    }
    this.timer = setTimeout(tick, 4)
  }
  stop() {
    clearTimeout(this.timer)
    const gap = performance.now() - this.last
    if (gap > 50) this.blocked += gap - 50
    if (gap > this.longest) this.longest = gap
    return { blockedMs: Math.round(this.blocked), longestMs: Math.round(this.longest) }
  }
}

function stats(times: number[]) {
  const s = [...times].sort((a, b) => a - b)
  const pick = (p: number) => s[Math.min(s.length - 1, Math.floor(s.length * p))]
  const r = (x: number) => Math.round(x * 100) / 100
  return { n: s.length, p50: r(pick(0.5)), p95: r(pick(0.95)), mean: r(s.reduce((a, b) => a + b, 0) / s.length) }
}

// ── Cross-thread message counter ─────────────────────────────────────────
let sent = 0
for (const proto of [BroadcastChannel.prototype, Worker.prototype] as any[]) {
  const orig = proto.postMessage
  proto.postMessage = function (...a: any[]) {
    sent++
    return orig.apply(this, a)
  }
}

/** Yield one macrotask (un-clamped) so timers/rendering get a turn. */
const yieldChannel = new MessageChannel()
function yieldTask(): Promise<void> {
  return new Promise((resolve) => {
    yieldChannel.port1.onmessage = () => resolve()
    yieldChannel.port2.postMessage(0)
  })
}

async function timed<T>(fn: () => Promise<T>) {
  const mon = new BlockMonitor()
  const t0 = performance.now()
  const value = await fn()
  const ms = performance.now() - t0
  return { value, ms: Math.round(ms * 10) / 10, ...mon.stop() }
}

async function series(count: number, fn: (i: number) => Promise<unknown>) {
  const mon = new BlockMonitor()
  const times: number[] = []
  const sentBefore = sent
  for (let i = 0; i < count; i++) {
    const t0 = performance.now()
    await fn(i)
    times.push(performance.now() - t0)
    // Let the event loop breathe between operations (as real UI code would),
    // so the monitor sees per-operation freezes rather than one long one.
    await yieldTask()
    await new Promise((r) => setTimeout(r, 0))
  }
  return { ...stats(times), msgsPerOp: Math.round(((sent - sentBefore) / count) * 10) / 10, ...mon.stop() }
}

async function openDb(): Promise<any> {
  const opts = { fs: fsKind, name: DB_NAME, key: STORAGE_KEY, durable: phase === 'seed' }
  if (mode === 'main') {
    const db = makeDb(opts)
    await db.waitReady
    return db
  }
  if (mode === 'stock') {
    const db = new PGliteWorker(new Worker('/worker-stock.js', { type: 'module' }), {
      dataDir: fsKind === 'mem' ? undefined : `idb://${DB_NAME}`,
      meta: opts,
    } as any)
    await db.waitReady
    return db
  }
  const db = new DirectWorkerDb(new Worker('/worker-direct.js', { type: 'module' }), opts)
  await db.waitReady
  return db
}

/**
 * In `batch` mode we emulate what TributaryStream would do if it routed
 * non-interactive transactions through a single round trip: reads become
 * batch([SET LOCAL search_path, query]).
 */
function readVia(db: any, stream: any) {
  if (mode !== 'batch') return (sql: string, params?: any[]) => stream.query(sql, params)
  const searchPath = `SET LOCAL search_path TO ${stream.getSchemaName()}, public`
  return async (sql: string, params?: any[]) => {
    const out = await db.batch([{ sql: searchPath }, { sql, params: params ?? [] }])
    return out[1]
  }
}

const body = (i: number) => `# Note ${i}\n\n` + 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(36)

/** The shipped worker mode, driven only through the public remote API. */
async function runTributary() {
  const results: Record<string, any> = { mode, fs: fsKind, phase }
  const worker = new Worker('/worker-tributary.js', { type: 'module' })
  let remote!: ReturnType<typeof connectTributaryWorker>
  const start = await timed(async () => {
    remote = connectTributaryWorker(worker, {
      name: DB_NAME,
      config: { fs: fsKind, key: STORAGE_KEY, durable: phase === 'seed' },
    })
    await remote.client.list()
  })
  results.startup = { ms: start.ms, sinceNavMs: Math.round(performance.now()), blockedMs: start.blockedMs, longestMs: start.longestMs }

  if (phase === 'warm') {
    const first = await timed(() => remote.call('bench.exec', `SELECT count(*)::int AS c, sum(length(body))::int AS bytes FROM seed.note`, []))
    results.warmFirstRead = { ms: first.ms, rows: first.value.rows[0] }
    await remote.close()
    return results
  }
  if (phase === 'seed') {
    await remote.call('bench.exec', `CREATE SCHEMA seed; CREATE TABLE seed.note (id int primary key, title text, body text)`)
    const rows = 2000 * N
    for (let off = 0; off < rows; off += 500) {
      await remote.call(
        'bench.exec',
        `INSERT INTO seed.note SELECT g, 'Note ' || g, repeat(md5(g::text), 64) FROM generate_series($1::int, $2::int) g`,
        [off, off + 499],
      )
    }
    results.seedRows = rows
    await remote.close()
    return results
  }

  const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(3))
  const privateKey = base64url.encode(Buffer.from(keyPair.secretKey))
  const stream = await remote.client.addWriteKey('bench', privateKey)

  await stream.exec(`CREATE TABLE note (id int primary key, title text, body text)`)
  const WRITES = 200 * N
  results.streamWrite = await series(WRITES, (i) =>
    stream.exec(`INSERT INTO note (id, title, body) VALUES ($1, $2, $3)`, [i, `Note ${i}`, body(i)]),
  )
  results.streamRead = await series(300, (i) => stream.query(`SELECT id, title, body FROM note WHERE id = $1`, [i % WRITES]))
  results.screenLoad25 = await series(20, (i) =>
    Promise.all(Array.from({ length: 25 }, (_, k) => stream.query(`SELECT id, title FROM note WHERE id = $1`, [(i * 25 + k) % WRITES]))),
  )
  results.bigRead = await series(10, () => stream.query(`SELECT id, title, body FROM note`))
  results.hugeRead = await series(5, () => stream.local().query(`SELECT g AS id, repeat(md5(g::text), 64) AS body FROM generate_series(1, 2500) g`))

  // A second device replays every blob — entirely inside the worker.
  const sync = await timed(() => remote.call('bench.syncReplay', privateKey))
  results.syncReplay = { blobs: WRITES + 1, ms: sync.ms, workerMs: Math.round(sync.value.ms), blockedMs: sync.blockedMs, longestMs: sync.longestMs, rows: sync.value.rows }

  await remote.close()
  return results
}

async function run() {
  if (mode === 'tributary') return runTributary()
  const results: Record<string, any> = { mode, fs: fsKind, phase }

  // ── Startup ────────────────────────────────────────────────────────────
  const start = await timed(async () => {
    const db = await openDb()
    await db.query('SELECT 1')
    return db
  })
  const db = start.value
  results.startup = { ms: start.ms, sinceNavMs: Math.round(performance.now()), blockedMs: start.blockedMs, longestMs: start.longestMs }

  const server = new FakeServer()
  const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(3))
  const privateKey = base64url.encode(Buffer.from(keyPair.secretKey))

  if (phase === 'warm') {
    // Data was written by a previous page load; measure first real read.
    const first = await timed(() => db.query(`SELECT count(*)::int AS c, sum(length(body))::int AS bytes FROM seed.note`))
    results.warmFirstRead = { ms: first.ms, rows: first.value.rows[0] }
    await db.close()
    return results
  }

  if (phase === 'seed') {
    // Bulk data so the warm phase has a realistically sized data dir to load.
    await db.exec(`CREATE SCHEMA seed; CREATE TABLE seed.note (id int primary key, title text, body text)`)
    const rows = 2000 * N
    for (let off = 0; off < rows; off += 500) {
      await db.query(
        `INSERT INTO seed.note SELECT g, 'Note ' || g, repeat(md5(g::text), 64) FROM generate_series($1::int, $2::int) g`,
        [off, off + 499],
      )
    }
    results.seedRows = rows
    await db.close()
    return results
  }

  const client = new TributaryClient({ server, db })
  const stream = await client.addWriteKey('bench', privateKey)
  const read = readVia(db, stream)

  // ── Raw round trip ─────────────────────────────────────────────────────
  results.rawSelect1 = await series(200, () => db.query('SELECT 1'))

  // ── Writes through the stream (local exec + encrypt + sign + persist) ──
  await stream.exec(`CREATE TABLE note (id int primary key, title text, body text)`)
  const WRITES = 200 * N
  results.streamWrite = await series(WRITES, (i) =>
    stream.exec(`INSERT INTO note (id, title, body) VALUES ($1, $2, $3)`, [i, `Note ${i}`, body(i)]),
  )

  // ── Point reads through the stream ─────────────────────────────────────
  results.streamRead = await series(300, (i) => read(`SELECT id, title, body FROM note WHERE id = $1`, [i % WRITES]))

  // ── A screen's worth of concurrent reads (25 queries fired together) ───
  results.screenLoad25 = await series(20, (i) =>
    Promise.all(Array.from({ length: 25 }, (_, k) => read(`SELECT id, title FROM note WHERE id = $1`, [(i * 25 + k) % WRITES]))),
  )

  // ── Large result set (~WRITES × 2 KB crossing the thread boundary) ─────
  results.bigRead = await series(10, () => read(`SELECT id, title, body FROM note`))

  // ── Very large result set (2500 rows × 2 KB ≈ 5 MB) ───────────────────
  results.hugeRead = await series(5, () => db.query(`SELECT g AS id, repeat(md5(g::text), 64) AS body FROM generate_series(1, 2500) g`))

  // ── Replay-shaped transaction: 1000 × (SAVEPOINT, INSERT, RELEASE) ────
  // Same statement shape as TributaryStream.sync() phase 2. In `batch` mode
  // the whole transaction is shipped to the worker in one message.
  {
    await db.exec(`CREATE TABLE replay_target (id int primary key, title text, body text)`)
    const groups = 1000
    const text = body(0)
    const replay = await timed(async () => {
      if (mode === 'batch') {
        const stmts: any[] = []
        for (let i = 0; i < groups; i++) {
          stmts.push({ sql: `SAVEPOINT b_${i}` })
          stmts.push({ sql: `INSERT INTO replay_target VALUES ($1, $2, $3)`, params: [i, `Note ${i}`, text] })
          stmts.push({ sql: `RELEASE SAVEPOINT b_${i}` })
        }
        await db.batch(stmts)
      } else {
        await db.transaction(async (tx: any) => {
          for (let i = 0; i < groups; i++) {
            await tx.exec(`SAVEPOINT b_${i}`)
            await tx.query(`INSERT INTO replay_target VALUES ($1, $2, $3)`, [i, `Note ${i}`, text])
            await tx.exec(`RELEASE SAVEPOINT b_${i}`)
          }
        })
      }
    })
    results.replayTx = { groups, ms: replay.ms, blockedMs: replay.blockedMs, longestMs: replay.longestMs }
  }

  // ── Initial sync: a second device replays every blob ───────────────────
  {
    const db2 = await openSecond()
    const client2 = new TributaryClient({ server, db: db2 })
    const stream2 = await client2.addWriteKey('bench', privateKey)
    const sync = await timed(() => stream2.sync(5000))
    const check = await stream2.query(`SELECT count(*)::int AS c FROM note`)
    results.syncReplay = { blobs: WRITES + 1, ms: sync.ms, blockedMs: sync.blockedMs, longestMs: sync.longestMs, rows: check.rows[0].c }
    await db2.close()
  }

  await db.close()
  return results
}

/** A second, empty database in the same mode (in-memory) for the sync replay. */
async function openSecond(): Promise<any> {
  if (mode === 'main') {
    const db = makeDb({ fs: 'mem', name: 'second' })
    await db.waitReady
    return db
  }
  if (mode === 'stock') {
    const db = new PGliteWorker(new Worker('/worker-stock.js', { type: 'module' }), {
      id: 'second',
      meta: { fs: 'mem', name: 'second' },
    } as any)
    await db.waitReady
    return db
  }
  const db = new DirectWorkerDb(new Worker('/worker-direct.js', { type: 'module' }), { fs: 'mem', name: 'second' })
  await db.waitReady
  return db
}

run().then(
  (r) => ((window as any).__result = r),
  (e) => ((window as any).__result = { error: String(e?.stack ?? e) }),
)
