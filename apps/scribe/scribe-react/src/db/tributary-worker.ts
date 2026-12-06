// Polyfill Buffer for browser compatibility (same as main.tsx; workers have
// their own global scope).
import { Buffer } from 'buffer'
;(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer

import { PGlite } from '@electric-sql/pglite'
import { EncryptedIdbFs, FlushOnCloseIdbFs, TributaryServer, serveTributaryWorker } from 'tributary-client'
import { hostSyncLoop } from 'scribe-react-sync/src/workerSync'
import { AUTH_REFRESH_NEEDED, AUTH_SET_TOKEN, type ScribeWorkerConfig } from './workerConfig'

/** How long to wait for a tab to answer a token-refresh request. */
const TOKEN_REFRESH_TIMEOUT_MS = 15_000

/**
 * The Scribe Tributary worker.
 *
 * Every tab starts one of these; the tabs elect a single leader, and only the
 * leader runs the callback below. It owns the local database, the server
 * connection and the background sync loop, so the UI thread never executes a
 * query, decrypts a blob or replays a sync batch.
 */
serveTributaryWorker<ScribeWorkerConfig>(({ name, config }) => {
  const server = new TributaryServer(config.apiUrl, config.apiKey)
  if (config.accessToken) server.setWriteAuthToken(config.accessToken)

  const db = config.encryptionKey
    ? new PGlite({
        fs: new EncryptedIdbFs(name, config.encryptionKey) as any,
        relaxedDurability: true,
      })
    : new PGlite({
        // Same on-disk layout as `idb://${name}`, plus a flush on close.
        fs: new FlushOnCloseIdbFs(name) as any,
        relaxedDurability: true,
      })

  return {
    db,
    server,
    setup(ctx) {
      // Auth lives on the main thread (Supabase needs localStorage), so tabs
      // push tokens in, and on a 401 we ask them for a fresh one.
      let waiting: Array<(token: string | undefined) => void> = []
      ctx.handle(AUTH_SET_TOKEN, (_clientId, token: string | undefined) => {
        server.setWriteAuthToken(token)
        const resolve = waiting
        waiting = []
        for (const fn of resolve) fn(token)
      })
      server.setAuthTokenRefresher(() => new Promise<string | undefined>((resolve) => {
        waiting.push(resolve)
        ctx.emit(AUTH_REFRESH_NEEDED, null)
        setTimeout(() => resolve(undefined), TOKEN_REFRESH_TIMEOUT_MS)
      }))

      return hostSyncLoop(ctx, { pollInterval: 1000 })
    },
  }
})
