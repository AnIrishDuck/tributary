// Real PGlite on disk, so that what one build leaves in the database is what
// the next finds.
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { FakeServer, FakeWorkerEnvironment, type FakeTab, UpgradeRequiredError } from 'tributary-client'
import {
  MAX_UPGRADE_ATTEMPTS, UPGRADE_ATTEMPTS_KEY, loadNewestBuild, watchForUpgrade,
  type ServiceWorkerLike, type ServiceWorkerRegistrationLike, type UpgradeEnvironment, type UpgradeState,
} from '../src/db/upgrade'

const FAST = { activeDelay: 1, idleDelay: 5, hiddenDelay: 3_600_000, errorDelay: 5 }

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await pause(5)
  }
}

/** sessionStorage for one tab: it survives that tab's reloads. */
class FakeStorage {
  private items = new Map<string, string>()
  getItem(key: string) { return this.items.get(key) ?? null }
  setItem(key: string, value: string) { this.items.set(key, value) }
  removeItem(key: string) { this.items.delete(key) }
}

class FakeServiceWorker implements ServiceWorkerLike {
  private listeners = new Set<() => void>()
  constructor(public state: string) {}
  addEventListener(_type: 'statechange', listener: () => void) { this.listeners.add(listener) }
  removeEventListener(_type: 'statechange', listener: () => void) { this.listeners.delete(listener) }
  become(state: string) {
    this.state = state
    for (const listener of [...this.listeners]) listener()
  }
  get listening() { return this.listeners.size }
}

/**
 * A service worker registration. `update()` finds `next`, if set, and starts
 * installing it; `fail` makes update() reject as it does offline.
 */
class FakeRegistration implements ServiceWorkerRegistrationLike {
  installing: FakeServiceWorker | null = null
  waiting: FakeServiceWorker | null = null
  updates = 0
  constructor(private next: FakeServiceWorker | null = null, private fail = false) {}
  async update() {
    this.updates++
    if (this.fail) throw new Error('offline')
    if (this.next) this.installing = this.next
  }
}

/** One browser tab, across its reloads: what upgrade.ts sees of the browser. */
function browserTab(registration?: FakeRegistration) {
  const tab = {
    storage: new FakeStorage(),
    reloads: 0,
    env: undefined as unknown as UpgradeEnvironment,
  }
  tab.env = {
    storage: tab.storage,
    serviceWorker: registration ? { getRegistration: async () => registration } : undefined,
    reload: () => { tab.reloads++ },
    activationTimeoutMs: 200,
  }
  return tab
}

describe('loadNewestBuild', () => {
  it('waits for the updated service worker to activate, then reloads', async () => {
    const incoming = new FakeServiceWorker('installing')
    const registration = new FakeRegistration(incoming)
    const tab = browserTab(registration)
    const done = loadNewestBuild({ ...tab.env, activationTimeoutMs: 10_000 })

    await until(() => incoming.listening > 0, 'the wait for activation')
    expect(registration.updates).toBe(1)
    incoming.become('installed')
    await pause(10)
    expect(tab.reloads).toBe(0)
    incoming.become('activated')
    await done
    expect(tab.reloads).toBe(1)
    expect(incoming.listening).toBe(0)
  })

  it('reloads at once when there is no newer service worker', async () => {
    const registration = new FakeRegistration(null)
    const tab = browserTab(registration)
    await loadNewestBuild(tab.env)
    expect(registration.updates).toBe(1)
    expect(tab.reloads).toBe(1)
  })

  it('reloads when the update cannot be fetched', async () => {
    const tab = browserTab(new FakeRegistration(null, true))
    await loadNewestBuild(tab.env)
    expect(tab.reloads).toBe(1)
  })

  it('reloads when the new service worker fails to install', async () => {
    const incoming = new FakeServiceWorker('installing')
    const tab = browserTab(new FakeRegistration(incoming))
    const done = loadNewestBuild({ ...tab.env, activationTimeoutMs: 10_000 })
    await until(() => incoming.listening > 0, 'the wait for activation')
    incoming.become('redundant')
    await done
    expect(tab.reloads).toBe(1)
  })

  it('reloads anyway when the new service worker never activates', async () => {
    const incoming = new FakeServiceWorker('installing')
    const tab = browserTab(new FakeRegistration(incoming))
    await loadNewestBuild(tab.env) // 200ms timeout
    expect(tab.reloads).toBe(1)
    expect(incoming.listening).toBe(0)
  })

  it('reloads without service workers', async () => {
    const tab = browserTab()
    await loadNewestBuild(tab.env)
    expect(tab.reloads).toBe(1)
  })
})

describe('watchForUpgrade', () => {
  let dirs: string[] = []
  let tabs: FakeTab[] = []

  afterEach(async () => {
    await Promise.all(tabs.map((tab) => Promise.race([tab.remote.close().catch(() => {}), pause(2000)])))
    tabs = []
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs = []
  })

  /** One device: builds of Scribe share a database on disk. */
  function device() {
    const env = new FakeWorkerEnvironment()
    const dir = mkdtempSync(join(tmpdir(), 'scribe-upgrade-'))
    dirs.push(dir)
    const server = new FakeServer()
    /** Load a build of the page in a tab: a worker on `appVersion`, watched for upgrades. */
    const load = (appVersion: number, browser: ReturnType<typeof browserTab>) => {
      const tab = env.spawn({ name: 'scribe-db', config: null }, () => ({ db: new PGlite(dir), server, sync: FAST }), { appVersion })
      tabs.push(tab)
      const states: UpgradeState[] = []
      const stop = watchForUpgrade(tab.remote, browser.env, (state) => states.push(state))
      return { ...tab, states, stop }
    }
    return { load }
  }

  it('reloads a page whose build is older than the database, and stops after a few tries', async () => {
    const { load } = device()

    // A newer build opened the database on this device and was closed.
    const newer = load(1, browserTab())
    await newer.remote.client.list()
    await newer.remote.close()

    // Now an older build loads (the service worker still had it). The worker
    // refuses the database; the page reloads to fetch the newer build.
    const browser = browserTab(new FakeRegistration(null))
    for (let attempt = 1; attempt <= MAX_UPGRADE_ATTEMPTS; attempt++) {
      const old = load(0, browser)
      await until(() => old.states.length > 0, `attempt ${attempt} to be refused`)
      expect(old.states).toEqual([{ kind: 'reloading', required: { protocol: expect.any(Number), app: 1 } }])
      await until(() => browser.reloads === attempt, `reload ${attempt}`)
      expect(browser.storage.getItem(UPGRADE_ATTEMPTS_KEY)).toBe(String(attempt))
      await expect(old.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError)
      await old.remote.close()
    }

    // Each reload served the same old build: stop reloading and ask the user.
    const stuck = load(0, browser)
    await until(() => stuck.states.length > 0, 'the last attempt to be refused')
    expect(stuck.states).toEqual([{ kind: 'stuck', required: { protocol: expect.any(Number), app: 1 } }])
    await pause(50)
    expect(browser.reloads).toBe(MAX_UPGRADE_ATTEMPTS)
    await stuck.remote.close()

    // Once the newer build loads in that tab, the count starts over.
    const upgraded = load(1, browser)
    await until(() => browser.storage.getItem(UPGRADE_ATTEMPTS_KEY) === null, 'the count to be cleared')
    expect(upgraded.states).toEqual([])
  })

  it('reloads an open tab when a newer build opens in another tab', async () => {
    const { load } = device()
    const oldBrowser = browserTab(new FakeRegistration(new FakeServiceWorker('activated')))
    const old = load(0, oldBrowser)
    await old.remote.client.list()
    expect(oldBrowser.storage.getItem(UPGRADE_ATTEMPTS_KEY)).toBeNull()

    const newer = load(1, browserTab())
    await until(() => old.states.length > 0, 'the old tab to retire')
    expect(old.states[0].kind).toBe('reloading')
    await until(() => oldBrowser.reloads === 1, 'the old tab to reload')
    expect(await newer.remote.client.list()).toEqual([])
    expect(newer.states).toEqual([])
  })

  it('does not count or reload twice when the same connection is watched again', async () => {
    const { load } = device()
    const newer = load(1, browserTab())
    await newer.remote.client.list()
    await newer.remote.close()

    const browser = browserTab()
    const old = load(0, browser)
    await until(() => old.states.length > 0, 'the old build to be refused')
    // React runs effects twice in development: unsubscribe, subscribe again.
    old.stop()
    const again: UpgradeState[] = []
    watchForUpgrade(old.remote, browser.env, (state) => again.push(state))
    expect(again).toEqual(old.states)
    await pause(50)
    expect(browser.reloads).toBe(1)
    expect(browser.storage.getItem(UPGRADE_ATTEMPTS_KEY)).toBe('1')
  })

  it('leaves a build that may use the database alone', async () => {
    const { load } = device()
    const browser = browserTab()
    browser.storage.setItem(UPGRADE_ATTEMPTS_KEY, '1')
    const tab = load(0, browser)
    await until(() => browser.storage.getItem(UPGRADE_ATTEMPTS_KEY) === null, 'the count to be cleared')
    await pause(50)
    expect(tab.states).toEqual([])
    expect(browser.reloads).toBe(0)
  })
})
