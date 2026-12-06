import { PGlite } from '@electric-sql/pglite'
import { EncryptedIdbFs } from '../../src/encryptedIdbFs'

/** Build a PGlite for the requested storage. Shared by main thread and workers. */
export function makeDb(opts: { fs: string; name: string; key?: Uint8Array }): PGlite {
  if (opts.fs === 'enc') {
    return new PGlite({ fs: new EncryptedIdbFs(opts.name, opts.key!) as any, relaxedDurability: true })
  }
  if (opts.fs === 'idb') {
    return new PGlite({ dataDir: `idb://${opts.name}`, relaxedDurability: true })
  }
  return new PGlite()
}
