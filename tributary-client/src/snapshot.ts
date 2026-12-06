/**
 * Database snapshots — a durable backup of a PGlite data directory.
 *
 * Browser storage (IndexedDB) can be reclaimed by the OS. On platforms that
 * offer storage the OS never evicts (e.g. a native app's data directory) we
 * periodically write the whole data directory there, and restore from it when
 * the browser-side database has gone missing.
 *
 * Snapshot format:
 *   magic "TSNP" (4 B) || version (1 B) || flags (1 B) || payload
 *
 *   flags bit 0 set   → payload is encryptBlob(tarball, key)
 *   flags bit 0 clear → payload is SHA-512(tarball) (64 B) || tarball
 *
 * Either way a damaged snapshot is detected when it is decoded (by the
 * secretbox authenticator or by the hash) rather than handed to Postgres.
 *
 * The tarball is whatever PGlite's dumpDataDir() produced (gzipped when the
 * runtime supports it).
 */

import { PGliteInterface } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import { encryptBlob, decryptBlob } from './encryptedIdbFs.js'

// ── Storage interface ───────────────────────────────────────────────────

/**
 * Where snapshots are kept. Implementations must make `write` atomic: after
 * a crash mid-write, `read` returns either the previous snapshot or the new
 * one, never a partial file.
 */
export interface SnapshotStore {
  /** Read a snapshot. Returns null if none exists under this name. */
  read(name: string): Promise<Uint8Array | null>
  /** Atomically replace the snapshot stored under this name. */
  write(name: string, data: Uint8Array): Promise<void>
  /** Delete a snapshot. A no-op if none exists. */
  remove(name: string): Promise<void>
}

/** In-memory SnapshotStore, for tests and as a reference implementation. */
export class MemorySnapshotStore implements SnapshotStore {
  private snapshots = new Map<string, Uint8Array>()

  async read(name: string): Promise<Uint8Array | null> {
    const data = this.snapshots.get(name)
    return data ? data.slice() : null
  }

  async write(name: string, data: Uint8Array): Promise<void> {
    this.snapshots.set(name, data.slice())
  }

  async remove(name: string): Promise<void> {
    this.snapshots.delete(name)
  }
}

// ── Encoding ────────────────────────────────────────────────────────────

const MAGIC = new Uint8Array([0x54, 0x53, 0x4e, 0x50]) // "TSNP"
const VERSION = 1
const FLAG_ENCRYPTED = 1
const HEADER_LENGTH = MAGIC.length + 2

/** Thrown when a snapshot cannot be decoded. */
export class SnapshotFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SnapshotFormatError'
  }
}

/**
 * Wrap a data directory tarball in the snapshot format, encrypting it when a
 * key is given.
 */
export function encodeSnapshot(tarball: Uint8Array, key?: Uint8Array): Uint8Array {
  const payload = key ? encryptBlob(tarball, key) : withHash(tarball)
  const out = new Uint8Array(HEADER_LENGTH + payload.length)
  out.set(MAGIC)
  out[MAGIC.length] = VERSION
  out[MAGIC.length + 1] = key ? FLAG_ENCRYPTED : 0
  out.set(payload, HEADER_LENGTH)
  return out
}

/**
 * Unwrap a snapshot back into a data directory tarball.
 *
 * The key must match how the snapshot was written: an encrypted snapshot
 * needs its key, and a plaintext snapshot is rejected when a key is given
 * (an account with encrypted storage must never load plaintext data).
 */
export function decodeSnapshot(data: Uint8Array, key?: Uint8Array): Uint8Array {
  if (data.length < HEADER_LENGTH || !MAGIC.every((b, i) => data[i] === b)) {
    throw new SnapshotFormatError('Not a snapshot (bad magic)')
  }
  const version = data[MAGIC.length]
  if (version !== VERSION) {
    throw new SnapshotFormatError(`Unsupported snapshot version ${version}`)
  }
  const encrypted = (data[MAGIC.length + 1] & FLAG_ENCRYPTED) !== 0
  const payload = data.subarray(HEADER_LENGTH)

  if (encrypted && !key) {
    throw new SnapshotFormatError('Snapshot is encrypted but no key was given')
  }
  if (!encrypted && key) {
    throw new SnapshotFormatError('Snapshot is not encrypted but a key was given')
  }
  if (!key) return verifyHash(payload)

  try {
    return decryptBlob(payload, key)
  } catch {
    throw new SnapshotFormatError('Snapshot decryption failed (wrong key or corrupted data)')
  }
}

function withHash(tarball: Uint8Array): Uint8Array {
  const out = new Uint8Array(nacl.hash.hashLength + tarball.length)
  out.set(nacl.hash(tarball))
  out.set(tarball, nacl.hash.hashLength)
  return out
}

function verifyHash(payload: Uint8Array): Uint8Array {
  if (payload.length < nacl.hash.hashLength) {
    throw new SnapshotFormatError('Snapshot is truncated')
  }
  const expected = payload.subarray(0, nacl.hash.hashLength)
  const tarball = payload.slice(nacl.hash.hashLength)
  if (!nacl.verify(expected, nacl.hash(tarball))) {
    throw new SnapshotFormatError('Snapshot is corrupted (hash mismatch)')
  }
  return tarball
}

// ── Writing and restoring ───────────────────────────────────────────────

/**
 * Write a snapshot of the database's data directory to the store.
 * Returns the size in bytes of the stored snapshot.
 */
export async function writeSnapshot(
  db: PGliteInterface,
  store: SnapshotStore,
  name: string,
  key?: Uint8Array
): Promise<number> {
  // No CHECKPOINT first: PGlite builds the tarball synchronously, so it is a
  // point-in-time copy of the data directory — the same state a crash would
  // leave — and Postgres replays its WAL when the copy is opened. Forcing a
  // checkpoint here would rewrite control files underneath any IndexedDB
  // sync that is in flight.
  const dump = await db.dumpDataDir('auto')
  const tarball = new Uint8Array(await dump.arrayBuffer())
  const encoded = encodeSnapshot(tarball, key)
  await store.write(name, encoded)
  return encoded.length
}

const GZIP_MAGIC = [0x1f, 0x8b]

/**
 * Read a snapshot from the store and return it in the form PGlite's
 * `loadDataDir` option expects. Returns null if no snapshot exists.
 *
 * Throws SnapshotFormatError if a snapshot exists but cannot be decoded.
 */
export async function readSnapshot(
  store: SnapshotStore,
  name: string,
  key?: Uint8Array
): Promise<Blob | null> {
  const data = await store.read(name)
  if (!data) return null
  const tarball = decodeSnapshot(data, key)
  const gzipped = GZIP_MAGIC.every((b, i) => tarball[i] === b)
  return new Blob([tarball as BlobPart], { type: gzipped ? 'application/gzip' : 'application/x-tar' })
}

/**
 * Whether PGlite already has a database in IndexedDB under this name.
 *
 * Used to decide whether to restore from a snapshot: PGlite refuses
 * `loadDataDir` when a database is already present.
 *
 * When IndexedDB cannot be inspected this returns true, so that callers err
 * on the side of not restoring over existing data.
 */
export async function idbDatabaseExists(dbName: string): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false
  if (typeof indexedDB.databases !== 'function') return true

  // PGlite's IdbFs (and EncryptedIdbFs) mount at /pglite/{name}; Emscripten's
  // IDBFS names the IndexedDB database after the mount point and keys each
  // file by its absolute path.
  const idbName = `/pglite/${dbName}`
  const databases = await indexedDB.databases()
  if (!databases.some((d) => d.name === idbName)) return false

  return new Promise<boolean>((resolve) => {
    const req = indexedDB.open(idbName)
    req.onerror = () => resolve(true)
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('FILE_DATA')) {
        db.close()
        resolve(false)
        return
      }
      const tx = db.transaction(['FILE_DATA'], 'readonly')
      const get = tx.objectStore('FILE_DATA').getKey(`${idbName}/PG_VERSION`)
      get.onsuccess = () => {
        db.close()
        resolve(get.result !== undefined)
      }
      get.onerror = () => {
        db.close()
        resolve(true)
      }
    }
  })
}

// ── Scheduling ──────────────────────────────────────────────────────────

export interface SnapshotSchedulerOptions {
  db: PGliteInterface
  store: SnapshotStore
  /** Name the snapshot is stored under. */
  name: string
  /** Optional 32-byte nacl.secretbox key. When given, snapshots are encrypted. */
  key?: Uint8Array
  /** How often to check for changes once started. Default: 60 seconds. */
  intervalMs?: number
  /** Called when a snapshot attempt fails. The scheduler keeps running. */
  onError?: (err: unknown) => void
}

/**
 * Keeps a snapshot up to date with a database.
 *
 * Changes are detected by comparing Postgres's WAL position, so no write
 * hooks are needed: `snapshotIfChanged()` is cheap when nothing was written.
 */
export class SnapshotScheduler {
  private readonly db: PGliteInterface
  private readonly store: SnapshotStore
  private readonly name: string
  private readonly key?: Uint8Array
  private readonly intervalMs: number
  private readonly onError: (err: unknown) => void

  private timer: ReturnType<typeof setInterval> | null = null
  private lastPosition: string | null = null
  private inFlight: Promise<boolean> | null = null

  constructor(options: SnapshotSchedulerOptions) {
    this.db = options.db
    this.store = options.store
    this.name = options.name
    this.key = options.key
    this.intervalMs = options.intervalMs ?? 60_000
    this.onError = options.onError ?? (() => {})
  }

  /** Begin checking for changes on a timer. */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.snapshotIfChanged()
    }, this.intervalMs)
  }

  /** Stop the timer. Does not take a final snapshot. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * Take a snapshot if the database has been written to since the last one.
   * Resolves to true if a snapshot was written. Never rejects — failures are
   * reported through `onError` and resolve to false.
   *
   * Calls made while a snapshot is in progress share that snapshot's result.
   */
  snapshotIfChanged(): Promise<boolean> {
    if (this.inFlight) return this.inFlight
    this.inFlight = this.run().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async run(): Promise<boolean> {
    try {
      // Read the position before dumping: a write racing with the dump is
      // then at worst snapshotted again next time, never missed.
      const position = await this.position()
      if (position === this.lastPosition) return false
      await writeSnapshot(this.db, this.store, this.name, this.key)
      this.lastPosition = position
      return true
    } catch (err) {
      this.onError(err)
      return false
    }
  }

  private async position(): Promise<string> {
    const result = await this.db.query<{ lsn: string }>(
      'SELECT pg_current_wal_insert_lsn()::text AS lsn'
    )
    return result.rows[0].lsn
  }
}
