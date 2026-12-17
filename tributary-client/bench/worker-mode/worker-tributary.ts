/**
 * Benchmark/e2e worker for the shipped worker mode. The server is a
 * FakeServer living in the worker. The host runs no application code, so the
 * one thing the benchmark needs beside it — a second device replaying the
 * stream — is a companion, asked to run through the event bus.
 */
import { PGlite } from '@electric-sql/pglite'
import { serveTributaryWorker } from '../../src/worker/serve'
import { deleteIndexedDatabase } from '../../src/worker/control'
import { FakeServer } from '../../src/fakeServer'
import { TributaryClient } from '../../src/tributaryClient'
import { makeDb } from './makeDb'

let server: FakeServer

serveTributaryWorker<{ fs: string; key?: Uint8Array; durable?: boolean }>(
  ({ name, config }) => {
    server = new FakeServer()
    return { db: makeDb({ ...config, name }), server }
  },
  {
    // Both IndexedDB filesystems keep their data under this name.
    destroy: ({ name }) => deleteIndexedDatabase(`/pglite/${name}`),
    companion(connection) {
      return connection.on<{ privateKey: string }>('bench.syncReplay', async ({ privateKey }) => {
        const db2 = new PGlite()
        const stream = await new TributaryClient({ server, db: db2 }).addWriteKey('bench', privateKey)
        const t0 = performance.now()
        await stream.sync(5000)
        const ms = performance.now() - t0
        const rows = (await stream.query(`SELECT count(*)::int AS c FROM note`)).rows[0] as { c: number }
        await db2.close()
        await connection.publish('bench.syncReplayDone', { ms, rows: rows.c })
      })
    },
  },
)
