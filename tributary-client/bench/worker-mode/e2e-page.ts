/**
 * Page driven by e2e.mjs: one tab of the shipped worker mode, with a small
 * `window.api` the test script calls through Playwright.
 */
import nacl from 'tweetnacl'
import * as base64url from 'urlsafe-base64'
import { connectTributaryWorker } from '../../src/worker/remote'

const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(5))
const privateKey = base64url.encode(Buffer.from(keyPair.secretKey))
const streamId = base64url.encode(Buffer.from(keyPair.publicKey))

let sent = 0
const origPost = Worker.prototype.postMessage
Worker.prototype.postMessage = function (this: Worker, ...a: any[]) {
  sent++
  return (origPost as any).apply(this, a)
} as any

const worker = new Worker('/worker-tributary.js', { type: 'module' })
const remote = connectTributaryWorker(worker, {
  name: 'e2e-db',
  config: { fs: 'enc', key: new Uint8Array(32).fill(9) },
})
const leaderChanges: Array<{ self: boolean; at: number }> = []
remote.onLeaderChange((info) => leaderChanges.push({ self: info.self, at: performance.now() }))

let closedReason: string | null = null
remote.onClosed((reason) => (closedReason = reason))

const stream = async () => (await remote.client.get('bench', streamId)) ?? (await remote.client.addWriteKey('bench', privateKey))

;(window as any).api = {
  leader: () => remote.leader,
  leaderChanges: () => leaderChanges,
  now: () => performance.now(),
  list: () => remote.client.list(),
  exec: async (sql: string, params?: any[]) => (await stream()).exec(sql, params),
  query: async (sql: string, params?: any[]) => (await (await stream()).query(sql, params)).rows,
  localExec: async (sql: string, params?: any[]) => (await stream()).local().exec(sql, params),
  localQuery: async (sql: string, params?: any[]) => (await (await stream()).local().query(sql, params)).rows,
  /** Median latency and messages posted by this tab per read. */
  timeReads: async (n: number) => {
    const s = await stream()
    const times: number[] = []
    const before = sent
    for (let i = 0; i < n; i++) {
      const t0 = performance.now()
      await s.query(`SELECT id, title FROM note WHERE id = $1`, [i % 50])
      times.push(performance.now() - t0)
    }
    times.sort((a, b) => a - b)
    return { p50: Math.round(times[n >> 1] * 100) / 100, msgsPerRead: (sent - before) / n }
  },
  /** Read-modify-write in a transaction, with a pause to invite interleaving. */
  bump: async () => (await stream()).local().transaction(async (tx: any) => {
    const { rows } = await tx.query(`SELECT n FROM counter`)
    await new Promise((r) => setTimeout(r, 10))
    await tx.query(`UPDATE counter SET n = $1`, [rows[0].n + 1])
  }),
  /** Open a transaction, write, and never finish (the tab is about to be closed). */
  hangInTransaction: async () => {
    const local = (await stream()).local()
    let opened!: () => void
    const ready = new Promise<void>((r) => (opened = r))
    void local.transaction(async (tx: any) => {
      await tx.query(`INSERT INTO scratch VALUES ($1)`, [999])
      opened()
      await new Promise(() => {})
    }).catch(() => {})
    await ready
  },
  close: () => remote.close(),
  shutdownAll: () => remote.shutdownAll(),
  destroy: () => remote.destroy(),
  /** Why this tab's worker stopped without being asked, if it has. */
  closedReason: () => closedReason,
  heldLocks: async () => (await navigator.locks.query()).held!.map((lock) => lock.name),
  databases: async () => (await indexedDB.databases()).map((db) => db.name),
  /** What destroy() records before doing anything else — as if its tab then died. */
  recordDestroy: () => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tributary-control', 1)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction('databases', 'readwrite')
      const store = tx.objectStore('databases')
      const get = store.get('e2e-db')
      get.onsuccess = () => store.put({ generation: get.result.generation + 1, destroyPending: true }, 'e2e-db')
      tx.oncomplete = () => { open.result.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  }),
}
;(window as any).ready = true
