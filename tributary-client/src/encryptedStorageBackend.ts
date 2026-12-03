/**
 * EncryptedStorageBackend — encryption at rest for a tomefs storage backend.
 *
 * tomefs stores a PGlite data directory as 8 KB pages plus per-file
 * metadata in a StorageBackend (IndexedDB or OPFS). This class wraps any
 * such backend and encrypts every page on its way to storage and decrypts
 * it on the way back, so Postgres and the tomefs page cache only ever see
 * plaintext while the browser's storage only ever holds ciphertext.
 *
 * Because encryption happens per page, a write re-encrypts only the pages
 * that changed (IDBFS-based encryption had to re-encrypt and rewrite whole
 * files, up to 1 GB per Postgres segment).
 *
 * Stored page:  nonce (24 B) || secretbox( pageIndex (4 B, BE) || page )
 *
 *   - XSalsa20-Poly1305 with a fresh random nonce per write.
 *   - The page index is authenticated, so a page cannot be moved to a
 *     different offset of a file without detection.
 *
 * What is NOT hidden or protected (see docs/security.md):
 *   - File metadata: paths (Postgres relfilenode numbers), sizes, modes and
 *     timestamps are stored in the clear, as is the number of pages.
 *   - Rollback: an attacker who can write to storage can replace a page
 *     with an older valid ciphertext of the same page index.
 *
 * A key-check record is written when the backend is first used, so opening
 * existing storage with the wrong key fails immediately with
 * StorageKeyError instead of surfacing later as a Postgres I/O error.
 */
import nacl from 'tweetnacl'
import type { StorageBackend, StorageChangeSet, FileMeta } from 'tomefs'
import { encryptBlob, decryptBlob } from './storageCrypto.js'

/** Thrown when storage exists but cannot be decrypted with the given key. */
export class StorageKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StorageKeyError'
  }
}

/**
 * Metadata path of the key-check record. Hidden from tomefs: it never
 * appears in listFiles()/readMeta(), so it is not restored as a file.
 */
const KEY_CHECK_PATH = '/__tributary_keycheck'
const KEY_CHECK_PLAINTEXT = new TextEncoder().encode('tributary-storage-v1')
const INDEX_BYTES = 4

type Page = { path: string; pageIndex: number; data: Uint8Array }

export class EncryptedStorageBackend implements StorageBackend {
  private readonly inner: StorageBackend
  private readonly key: Uint8Array

  /**
   * Prefer EncryptedStorageBackend.open(), which also verifies the key.
   *
   * @param inner  Backend that will hold the ciphertext.
   * @param key    32-byte nacl.secretbox key.
   */
  constructor(inner: StorageBackend, key: Uint8Array) {
    if (key.length !== nacl.secretbox.keyLength) {
      throw new Error(
        `EncryptedStorageBackend: key must be ${nacl.secretbox.keyLength} bytes, got ${key.length}`
      )
    }
    this.inner = inner
    // Copy so later mutation of the caller's array cannot change the key.
    this.key = new Uint8Array(key)
    if (inner.cleanupOrphanedPages) {
      this.cleanupOrphanedPages = () => inner.cleanupOrphanedPages!()
    }
    if (inner.applyChanges) {
      // Pages are sealed synchronously, so the change set is a snapshot of
      // the moment of the call, and the inner backend applies it atomically.
      this.applyChanges = (changes) =>
        inner.applyChanges!({ ...changes, pages: this.sealAll(changes.pages) })
    }
  }

  /**
   * Wrap `inner` and verify `key` against it.
   *
   * - Empty storage: writes the key-check record.
   * - Storage with a key-check record: verifies it; throws StorageKeyError
   *   on mismatch.
   * - Non-empty storage without a key-check record: throws StorageKeyError,
   *   since it was not written by this class (e.g. unencrypted data) and
   *   reading it as ciphertext would fail.
   */
  static async open(inner: StorageBackend, key: Uint8Array): Promise<EncryptedStorageBackend> {
    const backend = new EncryptedStorageBackend(inner, key)
    await backend.verifyKey()
    return backend
  }

  private async verifyKey(): Promise<void> {
    const record = await this.inner.readMeta(KEY_CHECK_PATH)
    if (record) {
      try {
        const opened = this.unseal(KEY_CHECK_PATH, 0, await this.inner.readPage(KEY_CHECK_PATH, 0))
        if (!opened || !equalBytes(opened, KEY_CHECK_PLAINTEXT)) throw new Error('unexpected contents')
      } catch {
        throw new StorageKeyError(
          'Local storage cannot be decrypted with this key (wrong password or corrupted key check)'
        )
      }
      return
    }

    const existing = await this.inner.listFiles()
    if (existing.length > 0) {
      throw new StorageKeyError(
        'Local storage holds data that was not written with encryption; refusing to open it as encrypted'
      )
    }
    // The record is one sealed page plus a metadata entry. The metadata
    // entry keeps the page from being collected as an orphan; syncAll
    // writes both atomically.
    const now = Date.now()
    await this.inner.syncAll(
      [{ path: KEY_CHECK_PATH, pageIndex: 0, data: this.seal(0, KEY_CHECK_PLAINTEXT) }],
      [{ path: KEY_CHECK_PATH, meta: { size: KEY_CHECK_PLAINTEXT.length, mode: 0, ctime: now, mtime: now } }]
    )
  }

  // ── Page encryption ───────────────────────────────────────────────

  private seal(pageIndex: number, data: Uint8Array): Uint8Array {
    const plain = new Uint8Array(INDEX_BYTES + data.length)
    new DataView(plain.buffer).setUint32(0, pageIndex, false)
    plain.set(data, INDEX_BYTES)
    return encryptBlob(plain, this.key)
  }

  private unseal(path: string, pageIndex: number, stored: Uint8Array | null): Uint8Array | null {
    if (stored === null) return null
    let plain: Uint8Array
    try {
      plain = decryptBlob(stored, this.key)
    } catch {
      throw new Error(
        `EncryptedStorageBackend: page ${pageIndex} of ${path} failed authentication (corrupted or tampered)`
      )
    }
    if (
      plain.length < INDEX_BYTES ||
      new DataView(plain.buffer, plain.byteOffset, INDEX_BYTES).getUint32(0, false) !== pageIndex
    ) {
      throw new Error(
        `EncryptedStorageBackend: page ${pageIndex} of ${path} was stored at a different offset (tampered)`
      )
    }
    // slice() so the result owns an exactly-sized buffer; tomefs may keep it.
    return plain.slice(INDEX_BYTES)
  }

  private sealAll(pages: Page[]): Page[] {
    return pages.map((p) => ({
      path: p.path,
      pageIndex: p.pageIndex,
      data: this.seal(p.pageIndex, p.data),
    }))
  }

  async readPage(path: string, pageIndex: number): Promise<Uint8Array | null> {
    return this.unseal(path, pageIndex, await this.inner.readPage(path, pageIndex))
  }

  async readPages(path: string, pageIndices: number[]): Promise<Array<Uint8Array | null>> {
    const stored = await this.inner.readPages(path, pageIndices)
    return stored.map((data, i) => this.unseal(path, pageIndices[i], data))
  }

  async readPageBatch(
    entries: Array<{ path: string; pageIndex: number }>
  ): Promise<Array<Uint8Array | null>> {
    const stored = await this.inner.readPageBatch(entries)
    return stored.map((data, i) => this.unseal(entries[i].path, entries[i].pageIndex, data))
  }

  writePage(path: string, pageIndex: number, data: Uint8Array): Promise<void> {
    return this.inner.writePage(path, pageIndex, this.seal(pageIndex, data))
  }

  writePages(pages: Page[]): Promise<void> {
    return this.inner.writePages(this.sealAll(pages))
  }

  syncAll(pages: Page[], metas: Array<{ path: string; meta: FileMeta }>): Promise<void> {
    // Pages are sealed synchronously, before the first await inside the
    // inner backend, so the batch is a consistent snapshot even if the
    // caller keeps mutating its buffers.
    return this.inner.syncAll(this.sealAll(pages), metas)
  }

  // ── Pass-through (no page contents involved) ──────────────────────

  deleteFile(path: string): Promise<void> {
    return this.inner.deleteFile(path)
  }
  deleteFiles(paths: string[]): Promise<void> {
    return this.inner.deleteFiles(paths)
  }
  deletePagesFrom(path: string, fromPageIndex: number): Promise<void> {
    return this.inner.deletePagesFrom(path, fromPageIndex)
  }
  renameFile(oldPath: string, newPath: string): Promise<void> {
    return this.inner.renameFile(oldPath, newPath)
  }
  countPages(path: string): Promise<number> {
    return this.inner.countPages(path)
  }
  countPagesBatch(paths: string[]): Promise<number[]> {
    return this.inner.countPagesBatch(paths)
  }
  maxPageIndex(path: string): Promise<number> {
    return this.inner.maxPageIndex(path)
  }
  maxPageIndexBatch(paths: string[]): Promise<number[]> {
    return this.inner.maxPageIndexBatch(paths)
  }
  writeMeta(path: string, meta: FileMeta): Promise<void> {
    return this.inner.writeMeta(path, meta)
  }
  writeMetas(entries: Array<{ path: string; meta: FileMeta }>): Promise<void> {
    return this.inner.writeMetas(entries)
  }
  deleteMeta(path: string): Promise<void> {
    return this.inner.deleteMeta(path)
  }
  deleteMetas(paths: string[]): Promise<void> {
    return this.inner.deleteMetas(paths)
  }
  deleteAll(paths: string[]): Promise<void> {
    return this.inner.deleteAll(paths)
  }

  // ── Metadata reads: hide the key-check record from tomefs ─────────

  async readMeta(path: string): Promise<FileMeta | null> {
    if (path === KEY_CHECK_PATH) return null
    return this.inner.readMeta(path)
  }

  async readMetas(paths: string[]): Promise<Array<FileMeta | null>> {
    const metas = await this.inner.readMetas(paths)
    return metas.map((meta, i) => (paths[i] === KEY_CHECK_PATH ? null : meta))
  }

  async listFiles(): Promise<string[]> {
    return (await this.inner.listFiles()).filter((path) => path !== KEY_CHECK_PATH)
  }

  /** Present only when the inner backend supports it. */
  cleanupOrphanedPages?: () => Promise<number>

  /** Atomic change set; present only when the inner backend supports it. */
  applyChanges?: (changes: StorageChangeSet) => Promise<void>
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}
