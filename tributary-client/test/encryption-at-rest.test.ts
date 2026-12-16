/**
 * End-to-end validation that EncryptedIdbFs actually hides data at rest.
 *
 * Strategy:
 *   1. Create two PGlite instances — one plain, one encrypted via EncryptedIdbFs.
 *   2. Insert a known "canary" phrase into a table in each.
 *   3. Dump every raw binary value from the corresponding IndexedDB database.
 *   4. Assert the canary IS present in the unencrypted dump
 *      and IS NOT present in the encrypted dump.
 */
import { describe, it, expect } from 'vitest'
import 'fake-indexeddb/auto'
import { PGlite } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import { EncryptedIdbFs, decryptBlob } from '../src/encryptedIdbFs'

// A distinctive string we can search for in raw bytes.
const CANARY = 'CANARY_PHRASE_e8f2a9b7c3d1'

/**
 * Collect all binary `contents` fields from every record in an IndexedDB
 * database. PGlite's IdbFs stores Emscripten filesystem entries as objects
 * with a typed-array `contents` property — this grabs them all, as bytes.
 * Emscripten stores many files as Int8Array, so every view type counts.
 */
function dumpIndexedDBBinary(dbName: string): Promise<Uint8Array[]> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      const chunks: Uint8Array[] = []
      const storeNames = Array.from(db.objectStoreNames)
      if (storeNames.length === 0) {
        db.close()
        resolve([])
        return
      }
      const tx = db.transaction(storeNames, 'readonly')
      let pending = storeNames.length
      for (const storeName of storeNames) {
        const store = tx.objectStore(storeName)
        const cursor = store.openCursor()
        cursor.onsuccess = function () {
          const c = cursor.result
          if (c) {
            const val = c.value
            const contents = val?.contents
            if (ArrayBuffer.isView(contents) && contents.byteLength > 0) {
              chunks.push(new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength))
            }
            c.continue()
          } else {
            pending--
            if (pending === 0) {
              db.close()
              resolve(chunks)
            }
          }
        }
        cursor.onerror = () => {
          pending--
          if (pending === 0) {
            db.close()
            resolve(chunks)
          }
        }
      }
    }
  })
}

/** Check whether `haystack` contains the UTF-8 encoded `needle`. */
function containsString(haystack: Uint8Array, needle: string): boolean {
  const encoded = new TextEncoder().encode(needle)
  outer: for (let i = 0; i <= haystack.length - encoded.length; i++) {
    for (let j = 0; j < encoded.length; j++) {
      if (haystack[i + j] !== encoded[j]) continue outer
    }
    return true
  }
  return false
}

/** Run `fn` on the FILE_DATA store of an IDBFS database, in one transaction. */
function withFileStore(
  dbName: string, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction(['FILE_DATA'], mode)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error) }
      fn(tx.objectStore('FILE_DATA'))
    }
  })
}

/** Paths of stored files whose non-empty contents are not a Uint8Array. */
async function nonUint8Paths(dbName: string): Promise<string[]> {
  const paths: string[] = []
  await withFileStore(dbName, 'readonly', store => {
    const cursor = store.openCursor()
    cursor.onsuccess = () => {
      const c = cursor.result
      if (!c) return
      const contents = c.value?.contents
      if (ArrayBuffer.isView(contents) && contents.byteLength > 0 && !(contents instanceof Uint8Array)) {
        paths.push(String(c.key))
      }
      c.continue()
    }
  })
  return paths
}

function anyContainsString(chunks: Uint8Array[], needle: string): boolean {
  return chunks.some(chunk => containsString(chunk, needle))
}

describe('encryption at rest: canary phrase visibility', () => {
  it('canary is visible in raw IndexedDB without encryption', async () => {
    const db = new PGlite({ dataDir: 'idb://test-canary-plain' })
    await db.exec(`CREATE TABLE IF NOT EXISTS notes (id SERIAL PRIMARY KEY, body TEXT)`)
    await db.exec(`INSERT INTO notes (body) VALUES ('${CANARY}')`)
    await db.close()

    const chunks = await dumpIndexedDBBinary('/pglite/test-canary-plain')
    expect(chunks.length).toBeGreaterThan(0)
    expect(anyContainsString(chunks, CANARY)).toBe(true)
  }, 60_000)

  it('canary is NOT visible in raw IndexedDB with encryption', async () => {
    const key = nacl.randomBytes(nacl.secretbox.keyLength)
    const db = new PGlite({
      fs: new EncryptedIdbFs('test-canary-encrypted', key) as any,
    })
    await db.exec(`CREATE TABLE IF NOT EXISTS notes (id SERIAL PRIMARY KEY, body TEXT)`)
    await db.exec(`INSERT INTO notes (body) VALUES ('${CANARY}')`)
    await db.close()

    const chunks = await dumpIndexedDBBinary('/pglite/test-canary-encrypted')
    expect(chunks.length).toBeGreaterThan(0)
    expect(anyContainsString(chunks, CANARY)).toBe(false)
  }, 60_000)

  // After a reload Postgres checkpoints the notes into their heap file with a
  // single write, which MEMFS keeps as an Int8Array rather than a Uint8Array.
  it('canary is NOT visible after reopening and writing more', async () => {
    const key = nacl.randomBytes(nacl.secretbox.keyLength)
    const idbName = '/pglite/test-canary-reopen'
    const second = 'SECOND_CANARY_4c1d9e7a'

    let db = new PGlite({ fs: new EncryptedIdbFs('test-canary-reopen', key) as any })
    await db.exec(`CREATE TABLE notes (id SERIAL PRIMARY KEY, body TEXT)`)
    await db.exec(`INSERT INTO notes (body) VALUES ('${CANARY}')`)
    await db.close()

    db = new PGlite({ fs: new EncryptedIdbFs('test-canary-reopen', key) as any })
    await db.exec(`INSERT INTO notes (body) VALUES ('${second}')`)
    await db.exec(`CHECKPOINT`)
    const rows = await db.query<{ body: string }>(`SELECT body FROM notes ORDER BY id`)
    expect(rows.rows.map(r => r.body)).toEqual([CANARY, second])
    await db.close()

    const chunks = await dumpIndexedDBBinary(idbName)
    expect(chunks.length).toBeGreaterThan(0)
    expect(anyContainsString(chunks, CANARY)).toBe(false)
    expect(anyContainsString(chunks, second)).toBe(false)
    // Every stored file decrypts with the key, i.e. none was stored as-is.
    for (const chunk of chunks) decryptBlob(chunk, key)
    expect(await nonUint8Paths(idbName)).toEqual([])
  }, 60_000)

  it('plaintext files left by earlier versions are encrypted on the next open', async () => {
    const key = nacl.randomBytes(nacl.secretbox.keyLength)
    const idbName = '/pglite/test-canary-legacy'

    let db = new PGlite({ fs: new EncryptedIdbFs('test-canary-legacy', key) as any })
    await db.exec(`CREATE TABLE notes (id SERIAL PRIMARY KEY, body TEXT)`)
    await db.exec(`INSERT INTO notes (body) VALUES ('${CANARY}')`)
    await db.exec(`CHECKPOINT`)
    await db.close()

    // Recreate what earlier versions stored: Int8Array contents, unencrypted.
    await withFileStore(idbName, 'readwrite', store => {
      const cursor = store.openCursor()
      cursor.onsuccess = () => {
        const c = cursor.result
        if (!c) return
        const contents = c.value?.contents
        if (contents instanceof Uint8Array && contents.length > 0) {
          const plain = decryptBlob(contents, key)
          c.update({ ...c.value, contents: new Int8Array(plain.buffer, plain.byteOffset, plain.byteLength) })
        }
        c.continue()
      }
    })
    expect(anyContainsString(await dumpIndexedDBBinary(idbName), CANARY)).toBe(true)

    // Opening is enough — no write is needed to trigger the re-encryption.
    db = new PGlite({ fs: new EncryptedIdbFs('test-canary-legacy', key) as any })
    const rows = await db.query<{ body: string }>(`SELECT body FROM notes`)
    expect(rows.rows.map(r => r.body)).toEqual([CANARY])
    await db.close()

    const chunks = await dumpIndexedDBBinary(idbName)
    expect(anyContainsString(chunks, CANARY)).toBe(false)
    for (const chunk of chunks) decryptBlob(chunk, key)
    expect(await nonUint8Paths(idbName)).toEqual([])

    // And the re-encrypted database still opens.
    db = new PGlite({ fs: new EncryptedIdbFs('test-canary-legacy', key) as any })
    const again = await db.query<{ body: string }>(`SELECT body FROM notes`)
    expect(again.rows.map(r => r.body)).toEqual([CANARY])
    await db.close()
  }, 60_000)
})
