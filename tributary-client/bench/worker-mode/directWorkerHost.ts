/**
 * PROTOTYPE — worker-thread half of the direct bridge. See directWorkerClient.ts.
 */
import type { PGlite } from '@electric-sql/pglite'

type TxOp =
  | { kind: 'query'; sql: string; params?: any[]; reply: (r: any, e?: any) => void }
  | { kind: 'exec'; sql: string; reply: (r: any, e?: any) => void }
  | { kind: 'end'; how: 'commit' | 'rollback'; reply: (r: any, e?: any) => void }

class OpQueue {
  private items: TxOp[] = []
  private waiter: ((op: TxOp) => void) | null = null
  push(op: TxOp) {
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w(op)
    } else this.items.push(op)
  }
  next(): Promise<TxOp> {
    const item = this.items.shift()
    if (item) return Promise.resolve(item)
    return new Promise((resolve) => (this.waiter = resolve))
  }
}

export function serveDirect(init: (options: any) => Promise<PGlite> | PGlite) {
  let db: PGlite
  let nextTx = 1
  const txs = new Map<number, OpQueue>()

  const api: Record<string, (...args: any[]) => Promise<any>> = {
    query: (sql, params) => db.query(sql, params),
    exec: (sql) => db.exec(sql),
    batch: (statements: { sql: string; params?: any[] }[]) =>
      db.transaction(async (tx) => {
        const out: any[] = []
        for (const s of statements) {
          out.push(s.params ? await tx.query(s.sql, s.params) : await tx.exec(s.sql))
        }
        return out
      }),
    txBegin: () =>
      new Promise<number>((resolveBegin, rejectBegin) => {
        const txId = nextTx++
        const queue = new OpQueue()
        txs.set(txId, queue)
        let endReply: ((r: any, e?: any) => void) | null = null
        db.transaction(async (tx) => {
          resolveBegin(txId)
          for (;;) {
            const op = await queue.next()
            if (op.kind === 'end') {
              endReply = op.reply
              if (op.how === 'rollback') await tx.rollback()
              return
            }
            try {
              op.reply(op.kind === 'query' ? await tx.query(op.sql, op.params) : await tx.exec(op.sql))
            } catch (e) {
              op.reply(undefined, e)
            }
          }
        }).then(
          () => { txs.delete(txId); endReply?.(null) },
          (e) => { txs.delete(txId); endReply ? endReply(undefined, e) : rejectBegin(e) },
        )
      }),
    txQuery: (txId, sql, params) =>
      new Promise((res, rej) => txs.get(txId)!.push({ kind: 'query', sql, params, reply: (r, e) => (e ? rej(e) : res(r)) })),
    txExec: (txId, sql) =>
      new Promise((res, rej) => txs.get(txId)!.push({ kind: 'exec', sql, reply: (r, e) => (e ? rej(e) : res(r)) })),
    txEnd: (txId, how) =>
      new Promise((res, rej) => txs.get(txId)!.push({ kind: 'end', how, reply: (r, e) => (e ? rej(e) : res(r)) })),
    syncToFs: () => db.syncToFs(),
    close: () => db.close(),
  }

  addEventListener('message', async (ev: MessageEvent) => {
    const msg = ev.data
    if (msg?.type === 'init') {
      try {
        db = await init(msg.options)
        await db.waitReady
        postMessage({ type: 'ready' })
      } catch (e: any) {
        postMessage({ type: 'init-error', message: String(e?.message ?? e) })
      }
      return
    }
    const { id, method, args } = msg
    try {
      const result = await api[method](...args)
      postMessage({ id, result })
    } catch (e: any) {
      postMessage({ id, error: { message: String(e?.message ?? e), code: e?.code } })
    }
  })
}
