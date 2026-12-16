// Polyfill Buffer for browser compatibility (same as main.tsx; workers have
// their own global scope).
import { Buffer } from 'buffer'
;(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer

import { PGlite } from '@electric-sql/pglite'
import { EncryptedIdbFs, FlushOnCloseIdbFs, TributaryServer, serveTributaryWorker } from 'tributary-client'
import { scribeSyncCompanion } from 'scribe-react-sync/src/workerSync'
import { SCRIBE_APP_VERSION, type ScribeWorkerConfig } from './workerConfig'

/**
 * The Scribe Tributary worker.
 *
 * Every tab starts one of these; the tabs elect a single leader, and only the
 * leader runs the code below. The Tributary host in it owns the local
 * database, the server connection and background sync, so the UI thread never
 * executes a query, decrypts a blob or replays a sync batch.
 *
 * The host itself is application-agnostic. Scribe's own post-sync work
 * (migrations, indexing, linked libraries) runs beside it as a companion that
 * talks to the host the same way a tab does.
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

  return { db, server }
}, {
  appVersion: SCRIBE_APP_VERSION,
  companion: (connection) => scribeSyncCompanion(connection),
})
