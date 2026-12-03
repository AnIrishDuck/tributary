/**
 * Browser harness for the storage tests (see run.mjs).
 *
 * Exposes the app's real persistence module on `window.scribeDb` so the
 * Playwright driver can open, query, crash and inspect the local database
 * in a real browser, with real IndexedDB, workers and SharedArrayBuffer.
 */
import * as persistence from '../../src/db/persistence'
import { storageDatabaseName } from 'tributary-client'

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** True if any value stored in the IndexedDB database contains `needle`. */
async function rawStorageContains(dbName: string, needle: string): Promise<{ records: number; found: boolean }> {
  const target = hex(new TextEncoder().encode(needle))
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(storageDatabaseName(dbName))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  let records = 0
  let found = false
  try {
    for (const store of Array.from(db.objectStoreNames)) {
      await new Promise<void>((resolve, reject) => {
        const cursor = db.transaction(store, 'readonly').objectStore(store).openCursor()
        cursor.onerror = () => reject(cursor.error)
        cursor.onsuccess = () => {
          const c = cursor.result
          if (!c) return resolve()
          records++
          const v = c.value
          let bytes: Uint8Array | null = null
          if (v instanceof ArrayBuffer) bytes = new Uint8Array(v)
          else if (ArrayBuffer.isView(v)) bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
          else bytes = new TextEncoder().encode(JSON.stringify(v))
          if (hex(bytes).includes(target)) found = true
          c.continue()
        }
      })
    }
  } finally {
    db.close()
  }
  return { records, found }
}

async function listDatabases(): Promise<string[]> {
  return (await indexedDB.databases()).map((d) => d.name ?? '').sort()
}

function createRawDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1)
    req.onupgradeneeded = () => req.result.createObjectStore('FILE_DATA')
    req.onsuccess = () => {
      req.result.close()
      resolve()
    }
    req.onerror = () => reject(req.error)
  })
}

const api = {
  ...persistence,
  rawStorageContains,
  listDatabases,
  createRawDatabase,
  crossOriginIsolated: () => globalThis.crossOriginIsolated,
}

declare global {
  interface Window {
    scribeDb: typeof api
  }
}
window.scribeDb = api
document.title = 'ready'
