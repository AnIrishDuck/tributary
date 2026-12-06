import { describe, it, expect, afterEach } from 'vitest'
import { MemorySnapshotStore } from 'tributary-client'
import { CachedKeyValueStore, MemoryKeyValueBackend } from './keyValueStore'
import { getPlatform, resetPlatform, setPlatform } from './platform'

describe('platform', () => {
  afterEach(() => resetPlatform())

  it('defaults to the web platform: localStorage, no snapshots, links to this page', () => {
    const platform = getPlatform()
    expect(platform.name).toBe('web')
    expect(platform.snapshots).toBeNull()
    expect(platform.authSessionInStorage).toBe(false)
    expect(platform.appBaseUrl).toBe(window.location.origin + window.location.pathname)

    platform.storage.setItem('platform-test', 'x')
    expect(localStorage.getItem('platform-test')).toBe('x')
    localStorage.removeItem('platform-test')
  })

  it('returns the same platform on every call', () => {
    expect(getPlatform()).toBe(getPlatform())
  })

  it('uses an installed platform until reset', async () => {
    const storage = await CachedKeyValueStore.open(new MemoryKeyValueBackend())
    const snapshots = new MemorySnapshotStore()
    setPlatform({
      name: 'tauri',
      storage,
      snapshots,
      appBaseUrl: 'https://scribe.example/',
      authSessionInStorage: true,
    })

    expect(getPlatform().name).toBe('tauri')
    expect(getPlatform().storage).toBe(storage)
    expect(getPlatform().snapshots).toBe(snapshots)
    expect(getPlatform().appBaseUrl).toBe('https://scribe.example/')

    resetPlatform()
    expect(getPlatform().name).toBe('web')
  })
})
