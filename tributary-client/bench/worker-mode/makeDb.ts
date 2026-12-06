import { PGlite } from '@electric-sql/pglite'
import { EncryptedIdbFs, FlushOnCloseIdbFs } from '../../src/encryptedIdbFs'

/** Build a PGlite for the requested storage. Shared by main thread and workers. */
export function makeDb(opts: { fs: string; name: string; key?: Uint8Array; durable?: boolean }): PGlite {
  // The app runs with relaxedDurability (flush to IndexedDB happens after the
  // query resolves). The seed phase turns it off so data is on disk before close().
  const relaxedDurability = !opts.durable
  if (opts.fs === 'enc') {
    return new PGlite({ fs: new EncryptedIdbFs(opts.name, opts.key!) as any, relaxedDurability })
  }
  if (opts.fs === 'idb') {
    return new PGlite({ fs: new FlushOnCloseIdbFs(opts.name) as any, relaxedDurability })
  }
  return new PGlite()
}
