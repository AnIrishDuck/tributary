/**
 * Benchmark/e2e worker for the shipped worker mode. The server is a
 * FakeServer living in the worker; `bench.*` handlers give the page the few
 * things the public API deliberately does not expose (raw SQL, a second device).
 */
import { PGlite } from '@electric-sql/pglite'
import { serveTributaryWorker } from '../../src/worker/serve'
import { FakeServer } from '../../src/fakeServer'
import { TributaryClient } from '../../src/tributaryClient'
import { makeDb } from './makeDb'

serveTributaryWorker<{ fs: string; key?: Uint8Array; durable?: boolean }>(({ name, config }) => {
  const server = new FakeServer()
  return {
    db: makeDb({ ...config, name }),
    server,
    setup(ctx) {
      ctx.handle('bench.exec', (_c, sql: string, params?: any[]) => (params ? ctx.db.query(sql, params) : ctx.db.exec(sql)))
      ctx.handle('bench.syncReplay', async (_c, privateKey: string) => {
        const db2 = new PGlite()
        const stream = await new TributaryClient({ server, db: db2 }).addWriteKey('bench', privateKey)
        const t0 = performance.now()
        await stream.sync(5000)
        const ms = performance.now() - t0
        const rows = (await stream.query(`SELECT count(*)::int AS c FROM note`)).rows[0] as { c: number }
        await db2.close()
        return { ms, rows: rows.c }
      })
    },
  }
})
