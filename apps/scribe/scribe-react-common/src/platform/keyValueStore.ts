/**
 * Small synchronous key-value storage, shaped like the parts of localStorage
 * the app uses. Holds drafts, the persisted root seed, and (on native
 * platforms) the auth session.
 *
 * Structurally compatible with scribe-data's DraftStore.
 */
export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  /** Return all keys currently in the store. */
  keys(): string[]
}

/** KeyValueStore backed by the browser's localStorage. */
export class LocalStorageKeyValueStore implements KeyValueStore {
  getItem(key: string): string | null {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  }

  setItem(key: string, value: string): void {
    try {
      localStorage.setItem(key, value)
    } catch {
      // localStorage may be full or unavailable
    }
  }

  removeItem(key: string): void {
    try {
      localStorage.removeItem(key)
    } catch {
      // ignore
    }
  }

  keys(): string[] {
    try {
      const result: string[] = []
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key) result.push(key)
      }
      return result
    } catch {
      return []
    }
  }
}

/**
 * Asynchronous storage that a CachedKeyValueStore persists to — for example
 * a file in a native app's data directory.
 */
export interface AsyncKeyValueBackend {
  entries(): Promise<Array<[string, string]>>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

/** In-memory AsyncKeyValueBackend, for tests and as a reference implementation. */
export class MemoryKeyValueBackend implements AsyncKeyValueBackend {
  private data = new Map<string, string>()

  async entries(): Promise<Array<[string, string]>> {
    return [...this.data.entries()]
  }

  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value)
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key)
  }
}

/**
 * A synchronous KeyValueStore over an asynchronous backend.
 *
 * All entries are loaded into memory when the store is opened, so reads are
 * synchronous. Writes update memory immediately and are sent to the backend
 * in the order they were made; `flush()` waits for them to land.
 */
export class CachedKeyValueStore implements KeyValueStore {
  private readonly cache: Map<string, string>
  private pending: Promise<void> = Promise.resolve()

  private constructor(
    private readonly backend: AsyncKeyValueBackend,
    entries: Array<[string, string]>,
    private readonly onError: (err: unknown) => void
  ) {
    this.cache = new Map(entries)
  }

  /**
   * Load every entry from the backend and return a ready-to-use store.
   *
   * @param onError Called when a write to the backend fails. The value stays
   *   in memory for this session but will be missing after a restart.
   */
  static async open(
    backend: AsyncKeyValueBackend,
    onError: (err: unknown) => void = () => {}
  ): Promise<CachedKeyValueStore> {
    return new CachedKeyValueStore(backend, await backend.entries(), onError)
  }

  getItem(key: string): string | null {
    return this.cache.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.cache.set(key, value)
    this.enqueue(() => this.backend.set(key, value))
  }

  removeItem(key: string): void {
    this.cache.delete(key)
    this.enqueue(() => this.backend.delete(key))
  }

  keys(): string[] {
    return [...this.cache.keys()]
  }

  /** Resolve once every write made so far has reached the backend (or failed). */
  flush(): Promise<void> {
    return this.pending
  }

  private enqueue(write: () => Promise<void>): void {
    this.pending = this.pending.then(write).catch(this.onError)
  }
}
