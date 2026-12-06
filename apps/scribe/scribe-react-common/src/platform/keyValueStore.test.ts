import { describe, it, expect, beforeEach } from 'vitest'
import {
  AsyncKeyValueBackend,
  CachedKeyValueStore,
  LocalStorageKeyValueStore,
  MemoryKeyValueBackend,
} from './keyValueStore'

/** A backend whose writes can be held back or made to fail. */
class ControlledBackend implements AsyncKeyValueBackend {
  readonly inner = new MemoryKeyValueBackend()
  readonly log: string[] = []
  failNext = false
  private gate: Promise<void> = Promise.resolve()
  private release: () => void = () => {}

  /** Hold all writes until `open()` is called. */
  close(): void {
    this.gate = new Promise((resolve) => {
      this.release = resolve
    })
  }

  open(): void {
    this.release()
  }

  entries() {
    return this.inner.entries()
  }

  async set(key: string, value: string) {
    await this.gate
    if (this.failNext) {
      this.failNext = false
      throw new Error('write failed')
    }
    this.log.push(`set ${key}=${value}`)
    await this.inner.set(key, value)
  }

  async delete(key: string) {
    await this.gate
    this.log.push(`delete ${key}`)
    await this.inner.delete(key)
  }
}

describe('LocalStorageKeyValueStore', () => {
  beforeEach(() => localStorage.clear())

  it('reads, writes, removes and lists keys through localStorage', () => {
    const store = new LocalStorageKeyValueStore()
    expect(store.getItem('a')).toBeNull()

    store.setItem('a', '1')
    store.setItem('b', '2')
    expect(store.getItem('a')).toBe('1')
    expect(localStorage.getItem('a')).toBe('1')
    expect(store.keys().sort()).toEqual(['a', 'b'])

    store.removeItem('a')
    expect(store.getItem('a')).toBeNull()
    expect(store.keys()).toEqual(['b'])
  })
})

describe('CachedKeyValueStore', () => {
  it('serves entries that were already in the backend when opened', async () => {
    const backend = new MemoryKeyValueBackend()
    await backend.set('existing', 'value')

    const store = await CachedKeyValueStore.open(backend)
    expect(store.getItem('existing')).toBe('value')
    expect(store.keys()).toEqual(['existing'])
  })

  it('returns null for a missing key', async () => {
    const store = await CachedKeyValueStore.open(new MemoryKeyValueBackend())
    expect(store.getItem('missing')).toBeNull()
  })

  it('makes writes readable immediately, before the backend has them', async () => {
    const backend = new ControlledBackend()
    const store = await CachedKeyValueStore.open(backend)

    backend.close()
    store.setItem('a', '1')
    expect(store.getItem('a')).toBe('1')
    expect(await backend.inner.entries()).toEqual([])

    backend.open()
    await store.flush()
    expect(await backend.inner.entries()).toEqual([['a', '1']])
  })

  it('persists writes so a store reopened on the same backend sees them', async () => {
    const backend = new MemoryKeyValueBackend()
    const first = await CachedKeyValueStore.open(backend)
    first.setItem('a', '1')
    first.setItem('b', '2')
    first.removeItem('a')
    await first.flush()

    const second = await CachedKeyValueStore.open(backend)
    expect(second.getItem('a')).toBeNull()
    expect(second.getItem('b')).toBe('2')
    expect(second.keys()).toEqual(['b'])
  })

  it('sends writes to the backend in the order they were made', async () => {
    const backend = new ControlledBackend()
    const store = await CachedKeyValueStore.open(backend)

    backend.close()
    store.setItem('a', '1')
    store.setItem('a', '2')
    store.removeItem('a')
    store.setItem('a', '3')
    backend.open()
    await store.flush()

    expect(backend.log).toEqual(['set a=1', 'set a=2', 'delete a', 'set a=3'])
    expect(await backend.inner.entries()).toEqual([['a', '3']])
  })

  it('reports a failed write and keeps persisting later writes', async () => {
    const backend = new ControlledBackend()
    const errors: unknown[] = []
    const store = await CachedKeyValueStore.open(backend, (err) => errors.push(err))

    backend.failNext = true
    store.setItem('lost', '1')
    store.setItem('kept', '2')
    await store.flush()

    expect(errors).toHaveLength(1)
    // The failed value is still readable this session...
    expect(store.getItem('lost')).toBe('1')
    // ...but only the later write reached the backend.
    expect(await backend.inner.entries()).toEqual([['kept', '2']])
  })
})
