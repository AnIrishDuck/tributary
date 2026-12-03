/** Helpers for inspecting and tampering with raw (fake) IndexedDB contents. */
import { createHash } from 'node:crypto'

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => resolve(req.result)
  })
}

function collectBinary(value: unknown, out: Uint8Array[]): void {
  if (value instanceof Uint8Array) out.push(value)
  else if (value instanceof ArrayBuffer) out.push(new Uint8Array(value))
  else if (ArrayBuffer.isView(value)) out.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  else if (typeof value === 'string') out.push(new TextEncoder().encode(value))
  else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectBinary(v, out)
  }
}

export interface RawRecord {
  store: string
  key: IDBValidKey
  value: unknown
}

/** Every record of every object store in the database. */
export async function dumpIndexedDB(dbName: string): Promise<RawRecord[]> {
  const db = await openDb(dbName)
  try {
    const records: RawRecord[] = []
    for (const store of Array.from(db.objectStoreNames)) {
      await new Promise<void>((resolve, reject) => {
        const cursor = db.transaction(store, 'readonly').objectStore(store).openCursor()
        cursor.onerror = () => reject(cursor.error)
        cursor.onsuccess = () => {
          const c = cursor.result
          if (!c) return resolve()
          records.push({ store, key: c.key, value: c.value })
          c.continue()
        }
      })
    }
    return records
  } finally {
    db.close()
  }
}

/** All bytes (binary values and strings, at any depth) stored in the database. */
export async function dumpIndexedDBBytes(dbName: string): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = []
  for (const record of await dumpIndexedDB(dbName)) collectBinary(record.value, chunks)
  return chunks
}

export function anyContains(chunks: Uint8Array[], needle: string): boolean {
  const encoded = Buffer.from(needle, 'utf8')
  return chunks.some((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).includes(encoded))
}

/** Overwrite one record in place. */
export async function putRaw(dbName: string, store: string, key: IDBValidKey, value: unknown): Promise<void> {
  const db = await openDb(dbName)
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite')
      tx.objectStore(store).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Digest of every key and value in the database, for cheap equality checks. */
export async function digestIndexedDB(dbName: string): Promise<string> {
  const hash = createHash('sha256')
  for (const record of await dumpIndexedDB(dbName)) {
    hash.update(`${record.store}\0${JSON.stringify(record.key)}\0`)
    const chunks: Uint8Array[] = []
    collectBinary(record.value, chunks)
    for (const chunk of chunks) hash.update(chunk)
    if (chunks.length === 0) hash.update(JSON.stringify(record.value))
  }
  return hash.digest('hex')
}

/**
 * Delete every database in the (fake) IndexedDB. fake-indexeddb keeps
 * databases for the life of the process and a PGlite database is tens of
 * megabytes, so storage tests call this after each test. Only for files
 * whose tests close their own storage: a database that is still open stays.
 */
export async function deleteAllDatabases(): Promise<void> {
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = request.onerror = request.onblocked = () => resolve()
    })
  }
}
