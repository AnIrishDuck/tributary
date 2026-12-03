/**
 * EncryptedStorageBackend unit tests, against tomefs's in-memory
 * StorageBackend so the stored ciphertext can be inspected and tampered
 * with directly.
 */
import { describe, it, expect } from 'vitest'
import nacl from 'tweetnacl'
import { MemoryBackend, PAGE_SIZE } from 'tomefs'
import { EncryptedStorageBackend, StorageKeyError } from '../src/encryptedStorageBackend'
import { BLOB_OVERHEAD } from '../src/storageCrypto'

const newKey = () => nacl.randomBytes(nacl.secretbox.keyLength)

function page(fill: number): Uint8Array {
  const data = new Uint8Array(PAGE_SIZE)
  for (let i = 0; i < data.length; i++) data[i] = (fill + i) & 0xff
  return data
}

const META = { size: PAGE_SIZE, mode: 0o100644, ctime: 1, mtime: 2 }

describe('EncryptedStorageBackend', () => {
  it('rejects keys of the wrong length', () => {
    expect(() => new EncryptedStorageBackend(new MemoryBackend(), new Uint8Array(16))).toThrow(/32 bytes/)
  })

  it('round-trips pages through every read and write method', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())

    await enc.writePage('/a', 0, page(1))
    await enc.writePages([
      { path: '/a', pageIndex: 1, data: page(2) },
      { path: '/b', pageIndex: 0, data: page(3) },
    ])
    await enc.syncAll([{ path: '/b', pageIndex: 5, data: page(4) }], [{ path: '/b', meta: META }])

    expect(await enc.readPage('/a', 0)).toEqual(page(1))
    expect(await enc.readPages('/a', [1, 0, 7])).toEqual([page(2), page(1), null])
    expect(
      await enc.readPageBatch([
        { path: '/b', pageIndex: 5 },
        { path: '/b', pageIndex: 0 },
        { path: '/missing', pageIndex: 0 },
      ])
    ).toEqual([page(4), page(3), null])
    expect(await enc.readMeta('/b')).toEqual(META)
    expect(await enc.maxPageIndex('/b')).toBe(5)
    expect(await enc.countPages('/a')).toBe(2)
  })

  it('stores only ciphertext, with a fresh nonce per write', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())
    const plain = page(9)

    await enc.writePage('/a', 0, plain)
    const first = (await inner.readPage('/a', 0))!
    await enc.writePage('/a', 0, plain)
    const second = (await inner.readPage('/a', 0))!

    expect(first.length).toBe(PAGE_SIZE + 4 + BLOB_OVERHEAD)
    expect(Buffer.from(first).includes(Buffer.from(plain.subarray(0, 64)))).toBe(false)
    // Same plaintext, different ciphertext: nothing leaks about equal pages.
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false)
  })

  it('does not leak that two pages have identical contents', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())
    const zeros = new Uint8Array(PAGE_SIZE)
    await enc.writePages([
      { path: '/a', pageIndex: 0, data: zeros },
      { path: '/a', pageIndex: 1, data: zeros },
    ])
    const [p0, p1] = await inner.readPages('/a', [0, 1])
    expect(Buffer.from(p0!).equals(Buffer.from(p1!))).toBe(false)
    // An all-zero page must not be stored as (mostly) zeros.
    expect(p0!.filter((b) => b === 0).length).toBeLessThan(PAGE_SIZE / 8)
  })

  it('detects a flipped ciphertext bit', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())
    await enc.writePage('/a', 0, page(1))

    const stored = (await inner.readPage('/a', 0))!.slice()
    stored[stored.length - 100] ^= 0x01
    await inner.writePage('/a', 0, stored)

    await expect(enc.readPage('/a', 0)).rejects.toThrow(/failed authentication/)
    await expect(enc.readPages('/a', [0])).rejects.toThrow(/failed authentication/)
  })

  it('detects truncated ciphertext', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())
    await enc.writePage('/a', 0, page(1))
    await inner.writePage('/a', 0, (await inner.readPage('/a', 0))!.slice(0, 10))
    await expect(enc.readPage('/a', 0)).rejects.toThrow(/failed authentication/)
  })

  it('detects a page moved to a different index', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())
    await enc.writePages([
      { path: '/a', pageIndex: 0, data: page(1) },
      { path: '/a', pageIndex: 1, data: page(2) },
    ])

    // Swap two valid ciphertexts within the file.
    const [c0, c1] = await inner.readPages('/a', [0, 1])
    await inner.writePage('/a', 0, c1!)
    await inner.writePage('/a', 1, c0!)

    await expect(enc.readPage('/a', 0)).rejects.toThrow(/different offset/)
    await expect(enc.readPage('/a', 1)).rejects.toThrow(/different offset/)
  })

  it('keeps pages readable after the backend renames a file', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())
    await enc.writePages([
      { path: '/old', pageIndex: 0, data: page(1) },
      { path: '/old', pageIndex: 3, data: page(2) },
    ])
    await enc.renameFile('/old', '/new')
    expect(await enc.readPages('/new', [0, 3])).toEqual([page(1), page(2)])
    expect(await enc.readPage('/old', 0)).toBeNull()
  })

  it('reopens with the same key and rejects a different one', async () => {
    const inner = new MemoryBackend()
    const key = newKey()
    const first = await EncryptedStorageBackend.open(inner, key)
    await first.syncAll([{ path: '/a', pageIndex: 0, data: page(1) }], [{ path: '/a', meta: META }])

    const again = await EncryptedStorageBackend.open(inner, key)
    expect(await again.readPage('/a', 0)).toEqual(page(1))

    await expect(EncryptedStorageBackend.open(inner, newKey())).rejects.toBeInstanceOf(StorageKeyError)
  })

  it('a failed open with the wrong key leaves the data intact', async () => {
    const inner = new MemoryBackend()
    const key = newKey()
    const first = await EncryptedStorageBackend.open(inner, key)
    await first.syncAll([{ path: '/a', pageIndex: 0, data: page(1) }], [{ path: '/a', meta: META }])

    await expect(EncryptedStorageBackend.open(inner, newKey())).rejects.toBeInstanceOf(StorageKeyError)

    const again = await EncryptedStorageBackend.open(inner, key)
    expect(await again.readPage('/a', 0)).toEqual(page(1))
    expect(await again.listFiles()).toEqual(['/a'])
  })

  it('refuses to open unencrypted storage as encrypted', async () => {
    const inner = new MemoryBackend()
    await inner.syncAll([{ path: '/a', pageIndex: 0, data: page(1) }], [{ path: '/a', meta: META }])

    await expect(EncryptedStorageBackend.open(inner, newKey())).rejects.toBeInstanceOf(StorageKeyError)
    // ...and must not have modified it.
    expect(await inner.listFiles()).toEqual(['/a'])
    expect(await inner.readPage('/a', 0)).toEqual(page(1))
  })

  it('hides the key-check record from the filesystem layer', async () => {
    const inner = new MemoryBackend()
    const enc = await EncryptedStorageBackend.open(inner, newKey())
    await enc.writeMeta('/a', META)

    const innerFiles = await inner.listFiles()
    const hidden = innerFiles.filter((p) => p !== '/a')
    expect(hidden).toHaveLength(1)

    expect(await enc.listFiles()).toEqual(['/a'])
    expect(await enc.readMeta(hidden[0])).toBeNull()
    expect(await enc.readMetas(['/a', hidden[0]])).toEqual([META, null])
  })

  it('exposes cleanupOrphanedPages only when the inner backend has it', async () => {
    const inner = new MemoryBackend()
    const key = newKey()
    const enc = await EncryptedStorageBackend.open(inner, key)
    expect(typeof enc.cleanupOrphanedPages).toBe(typeof inner.cleanupOrphanedPages)

    const bare = Object.create(inner)
    bare.cleanupOrphanedPages = undefined
    expect(new EncryptedStorageBackend(bare, key).cleanupOrphanedPages).toBeUndefined()
  })

  it('orphan cleanup keeps the key-check record', async () => {
    const inner = new MemoryBackend()
    const key = newKey()
    const enc = await EncryptedStorageBackend.open(inner, key)
    await enc.writePage('/orphan', 0, page(1)) // page without metadata
    await enc.syncAll([{ path: '/kept', pageIndex: 0, data: page(2) }], [{ path: '/kept', meta: META }])

    if (enc.cleanupOrphanedPages) {
      expect(await enc.cleanupOrphanedPages()).toBe(1)
      expect(await enc.readPage('/orphan', 0)).toBeNull()
    }
    expect(await enc.readPage('/kept', 0)).toEqual(page(2))
    // Still opens: the key check survived cleanup.
    await EncryptedStorageBackend.open(inner, key)
  })

  it('is unaffected by later mutation of the caller-supplied key', async () => {
    const inner = new MemoryBackend()
    const key = newKey()
    const original = key.slice()
    const enc = await EncryptedStorageBackend.open(inner, key)
    key.fill(0)
    await enc.writePage('/a', 0, page(1))
    const again = await EncryptedStorageBackend.open(inner, original)
    expect(await again.readPage('/a', 0)).toEqual(page(1))
  })

  it('applies an atomic change set with sealed pages, snapshotting at the call', async () => {
    const inner = new MemoryBackend()
    const key = newKey()
    const enc = await EncryptedStorageBackend.open(inner, key)
    await enc.syncAll(
      [
        { path: '/old', pageIndex: 0, data: page(1) },
        { path: '/long', pageIndex: 0, data: page(2) },
        { path: '/long', pageIndex: 1, data: page(3) },
      ],
      [
        { path: '/old', meta: META },
        { path: '/long', meta: { ...META, size: 2 * PAGE_SIZE } },
      ]
    )

    const fresh = page(9)
    const pending = enc.applyChanges!({
      deleteFiles: ['/old'],
      truncations: [{ path: '/long', fromPageIndex: 1 }],
      deleteMetas: ['/old'],
      pages: [{ path: '/new', pageIndex: 0, data: fresh }],
      metas: [
        { path: '/new', meta: META },
        { path: '/long', meta: META },
      ],
    })
    fresh.fill(0) // caller reuses its buffer before the write completes
    await pending

    expect((await enc.listFiles()).sort()).toEqual(['/long', '/new'])
    expect(await enc.readPage('/old', 0)).toBeNull()
    expect(await enc.readPage('/long', 1)).toBeNull()
    expect(await enc.readPage('/new', 0)).toEqual(page(9))
    // Stored sealed, not in the clear.
    const stored = await inner.readPage('/new', 0)
    expect(stored!.length).toBe(PAGE_SIZE + 4 + BLOB_OVERHEAD)
    // The key check is untouched.
    await EncryptedStorageBackend.open(inner, key)
  })

  it('offers applyChanges only when the inner backend is atomic', async () => {
    const atomic = new MemoryBackend()
    const sequential = new MemoryBackend() as MemoryBackend & { applyChanges?: unknown }
    sequential.applyChanges = undefined
    expect(new EncryptedStorageBackend(atomic, newKey()).applyChanges).toBeDefined()
    expect(new EncryptedStorageBackend(sequential, newKey()).applyChanges).toBeUndefined()
  })
})
