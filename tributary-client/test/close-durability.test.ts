// With relaxedDurability PGlite flushes to IndexedDB *after* a query resolves,
// and PGlite.close() does not wait for (or perform) a final flush. Our
// filesystems must therefore flush in closeFs(), or a clean shutdown — logout,
// or a worker handing leadership to another tab — silently drops recent writes.
import 'fake-indexeddb/auto'
import { describe, it, expect } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import { EncryptedIdbFs, FlushOnCloseIdbFs } from '../src/encryptedIdbFs'

const key = nacl.randomBytes(nacl.secretbox.keyLength)

const filesystems = [
  { label: 'EncryptedIdbFs', make: (name: string) => new EncryptedIdbFs(name, key) },
  { label: 'FlushOnCloseIdbFs', make: (name: string) => new FlushOnCloseIdbFs(name) },
]

describe('close() persists everything written under relaxedDurability', () => {
  for (const { label, make } of filesystems) {
    it(label, async () => {
      const name = `close-durability-${label}`
      const open = () => new PGlite({ fs: make(name) as any, relaxedDurability: true })

      const first = open()
      await first.exec(`CREATE TABLE notes (id int primary key, body text)`)
      for (let i = 0; i < 20; i++) {
        await first.query(`INSERT INTO notes VALUES ($1, $2)`, [i, `note ${i}`])
      }
      // No pause: close immediately after the last write.
      await first.close()

      const second = open()
      const result = await second.query<{ c: number }>(`SELECT count(*)::int AS c FROM notes`)
      expect(result.rows[0].c).toBe(20)
      await second.close()
    }, 60_000)
  }
})
