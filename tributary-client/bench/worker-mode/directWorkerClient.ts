/**
 * PROTOTYPE — main-thread half of a "direct" PGlite worker bridge.
 *
 * Unlike PGliteWorker (which forwards every wire-protocol message and every
 * mutex acquire/release as its own BroadcastChannel round trip), this bridge
 * sends one postMessage per *API call*: query(), exec(), each tx.query(), and
 * batch() (a whole non-interactive transaction in a single message).
 *
 * It implements only the subset of PGliteInterface that tributary-client uses.
 * No multi-tab leader election — same guarantees as main-thread PGlite.
 */
export interface BatchStatement {
  sql: string
  params?: unknown[]
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void }

export class DirectWorkerDb {
  private worker: Worker
  private nextId = 1
  private pending = new Map<number, Pending>()
  readonly waitReady: Promise<void>

  constructor(worker: Worker, options: Record<string, unknown>) {
    this.worker = worker
    this.waitReady = new Promise<void>((resolve, reject) => {
      const onMsg = (ev: MessageEvent) => {
        if (ev.data?.type === 'ready') {
          worker.removeEventListener('message', onMsg)
          resolve()
        } else if (ev.data?.type === 'init-error') {
          reject(new Error(ev.data.message))
        }
      }
      worker.addEventListener('message', onMsg)
    })
    worker.addEventListener('message', (ev: MessageEvent) => {
      const { id, result, error } = ev.data ?? {}
      if (id === undefined) return
      const p = this.pending.get(id)
      if (!p) return
      this.pending.delete(id)
      if (error) p.reject(Object.assign(new Error(error.message), error))
      else p.resolve(result)
    })
    worker.postMessage({ type: 'init', options })
  }

  private call<T = any>(method: string, ...args: unknown[]): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, method, args })
    })
  }

  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[]; fields: any[]; affectedRows?: number }> {
    return this.call('query', sql, params)
  }

  exec(sql: string): Promise<any[]> {
    return this.call('exec', sql)
  }

  /** Run statements in ONE round trip, wrapped in a single transaction. */
  batch(statements: BatchStatement[]): Promise<any[]> {
    return this.call('batch', statements)
  }

  /** Interactive transaction: one round trip per tx call, plus begin/end. */
  async transaction<T>(callback: (tx: any) => Promise<T>): Promise<T> {
    const txId = await this.call<number>('txBegin')
    let closed = false
    const tx = {
      query: (sql: string, params?: unknown[]) => this.call('txQuery', txId, sql, params),
      exec: (sql: string) => this.call('txExec', txId, sql),
      rollback: async () => {
        closed = true
        await this.call('txEnd', txId, 'rollback')
      },
      get closed() {
        return closed
      },
    }
    let result: T
    try {
      result = await callback(tx)
    } catch (e) {
      if (!closed) await this.call('txEnd', txId, 'rollback')
      throw e
    }
    if (!closed) await this.call('txEnd', txId, 'commit')
    return result
  }

  syncToFs(): Promise<void> {
    return this.call('syncToFs')
  }

  async close(): Promise<void> {
    await this.call('close')
    this.worker.terminate()
  }
}
