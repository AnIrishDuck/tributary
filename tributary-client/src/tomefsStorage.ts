/**
 * Persistent PGlite storage on tomefs.
 *
 * tomefs is a page-cached Emscripten filesystem: the PGlite data directory
 * is stored as 8 KB pages in IndexedDB and only the working set is held in
 * memory. This module wires tomefs, optional encryption at rest and PGlite
 * together. There are two ways to run it; both use the same on-disk format,
 * so an app can move between them freely:
 *
 *   Worker mode (bounded memory)
 *     PGlite runs in a Web Worker and reaches IndexedDB through a
 *     SharedArrayBuffer bridge to a second "storage" worker. Pages are
 *     loaded on demand. Requires cross-origin isolation (COOP/COEP).
 *
 *       storage worker:  serveStorage()            (storageBackend.ts)
 *       PGlite worker:   createSabPGliteFs(sab)
 *
 *   Preload mode (no SharedArrayBuffer needed)
 *     All pages are loaded (and decrypted) into memory when the database is
 *     opened; writes are still incremental. Works on the main thread.
 *
 *       createPreloadedPGliteFs({ dbName, encryptionKey })
 *
 * Always create PGlite with `startParams: crashSafeStartParams()` when
 * using these filesystems. See that function for why.
 */
import { PGlite, MemoryFS } from '@electric-sql/pglite'
import { PreloadBackend, SabClient } from 'tomefs'
import type { SyncStorageBackend } from 'tomefs'
import { createTomeFSPGlite, crashSafeStartParams as tomefsCrashSafeStartParams } from 'tomefs/pglite'
import { openStorage } from './storageBackend.js'
import type { StorageOptions } from './storageBackend.js'

export interface PGliteFsOptions {
  /** Pages kept in the tomefs cache (8 KB each). Default 4096 = 32 MB. */
  maxPages?: number
}

/**
 * Postgres start parameters that make PGlite crash-safe on tomefs.
 *
 * PGlite's defaults run Postgres with fsync off. tomefs persists pages
 * incrementally, so with fsync off a crash (tab closed, browser killed)
 * in the middle of a checkpoint or large transaction can leave a database
 * that no longer starts. These parameters turn fsync on, which makes
 * Postgres force WAL to storage before the data that depends on it.
 */
export function crashSafeStartParams(): string[] {
  return tomefsCrashSafeStartParams(PGlite.defaultStartParams)
}

/** A PGlite filesystem plus the resources behind it. */
export interface PGliteStorage {
  /** Pass as `fs` to `new PGlite({ fs, startParams: crashSafeStartParams() })`. */
  fs: any
  /**
   * Release storage resources. Call after `pglite.close()`, which performs
   * the final flush.
   */
  dispose(): void
}

function createFs(backend: SyncStorageBackend, options?: PGliteFsOptions): any {
  return createTomeFSPGlite({ MemoryFS, backend, maxPages: options?.maxPages })
}

/**
 * Preload mode: open storage and build a PGlite filesystem that works
 * without SharedArrayBuffer (main thread, or a worker without isolation).
 *
 * The whole database is read into memory here, so this resolves only once
 * everything has been loaded and, if encrypted, authenticated.
 */
export async function createPreloadedPGliteFs(
  options: StorageOptions & PGliteFsOptions
): Promise<PGliteStorage> {
  const storage = await openStorage(options)
  try {
    const preload = new PreloadBackend(storage.backend)
    await preload.init()
    return { fs: createFs(preload, options), dispose: storage.close }
  } catch (err) {
    storage.close()
    throw err
  }
}

/**
 * Worker mode, PGlite-worker side: build a PGlite filesystem that reaches
 * storage through `sab`. Must run in a worker (it blocks with Atomics.wait),
 * and only after the storage worker has reported that it is serving `sab`.
 */
export function createSabPGliteFs(sab: SharedArrayBuffer, options?: PGliteFsOptions): any {
  return createFs(new SabClient(sab), options)
}

/** Whether worker mode can be used in the current context. */
export function canUseWorkerStorage(): boolean {
  return (
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true
  )
}
