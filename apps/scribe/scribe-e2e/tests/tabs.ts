// Helpers for tests with several tabs of one browser on the same account.
//
// In worker mode every tab starts a Tributary worker (a "node"); the nodes
// elect one leader, which owns the local database and runs background sync
// for all of them (see tributary-client/src/worker/). None of that is visible
// in the UI, so these helpers look at it from outside the app:
//
//   - The election is done with Web Locks, and `navigator.locks.query()`
//     shows every lock of the origin. That is enough to tell how many nodes
//     there are, which one leads, and how many are waiting to take over.
//   - A tab can start one more worker from the app's own worker script and
//     speak the wire protocol to it. That "probe" joins as a follower and can
//     ask the leader anything a tab can, such as which migrations a library's
//     local schema has had.
import type { BrowserContext, Page, Worker } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { BUILD_COOKIE } from '../scripts/static-server.mjs'
import { expect, stack, createUser, onboard, login, createLibrary, addNote, type TestUser } from './helpers'

export type Build = 'current' | 'future'

/** Names of the migrations only the future build has (see future/vite.config.ts). */
export const FUTURE_LOCAL_MIGRATION = '9001_e2e_future_local'
export const FUTURE_SYNCED_MIGRATION = '9001_e2e_future_synced'

const ACCOUNT_MENU = { name: 'Account menu' } as const

/**
 * What a tab logs when the leader goes away while its home page is writing
 * its library cache. Writes in flight across a hand-over are rejected by
 * design (LeaderChangedError); the home page reads again on the next sync
 * status, so nothing is lost. Tests that take a leader away allow it.
 */
export const HAND_OVER_NOISE = /Failed to fetch home data: LeaderChangedError/

/**
 * What signing out (or clearing) logs when it closes the worker with work
 * still pending: the tab's own requests are rejected, and so is whatever the
 * leader's companion was doing. See the known-bug test in multi-tab.spec.ts.
 */
export const SIGN_OUT_NOISE = /Tributary worker connection is closed|PGlite is closing/

/** Waits until the app in `page` is signed in and showing a page (not the login or setup screen). */
export async function expectAppReady(page: Page): Promise<void> {
  await expect(page.getByRole('main')).toBeVisible({ timeout: 60_000 })
}

/**
 * Opens another tab in the same browser as `from` (same storage, same
 * account, same database) and waits for the app in it.
 */
export async function openTab(from: Page | BrowserContext, url: string = stack().appUrl): Promise<Page> {
  const context = 'context' in from ? from.context() : from
  const page = await context.newPage()
  await page.goto(url)
  await expectAppReady(page)
  return page
}

// ---------------------------------------------------------------------------
// Leader election, observed through Web Locks
// ---------------------------------------------------------------------------

export interface Topology {
  /** Name of the database the nodes coordinate on, or null if there are no nodes. */
  db: string | null
  /** Node id of the leader, or null while nobody holds the leader lock. */
  leader: string | null
  /** Ids of all live nodes (one per tab that has started its worker). */
  nodes: string[]
  /** How many nodes are queued for the leader lock. */
  waiting: number
}

interface LockSnapshot {
  held: { name: string; clientId: string }[]
  pending: { name: string; clientId: string }[]
}

async function locks(page: Page): Promise<LockSnapshot> {
  return await page.evaluate(async () => {
    const pick = (l: LockInfo) => ({ name: l.name ?? '', clientId: l.clientId ?? '' })
    const snapshot = await navigator.locks.query()
    return { held: (snapshot.held ?? []).map(pick), pending: (snapshot.pending ?? []).map(pick) }
  })
}

const LEADER_LOCK = 'tributary-leader:'
const NODE_LOCK = 'tributary-node:'

function readTopology(snapshot: LockSnapshot): Topology {
  const leaderLock = snapshot.held.find((l) => l.name.startsWith(LEADER_LOCK))
  const nodeLocks = snapshot.held.filter((l) => l.name.startsWith(NODE_LOCK))
  const nodeOfClient = new Map(nodeLocks.map((l) => [l.clientId, l.name.slice(l.name.lastIndexOf(':') + 1)]))
  const anyLeaderLock = leaderLock ?? snapshot.pending.find((l) => l.name.startsWith(LEADER_LOCK))
  const databases = new Set(nodeLocks.map((l) => l.name.slice(NODE_LOCK.length, l.name.lastIndexOf(':'))))
  if (databases.size > 1) throw new Error(`nodes of more than one database are running: ${[...databases].join(', ')}`)
  return {
    db: anyLeaderLock ? anyLeaderLock.name.slice(LEADER_LOCK.length) : null,
    leader: leaderLock ? nodeOfClient.get(leaderLock.clientId) ?? null : null,
    nodes: [...nodeOfClient.values()].sort(),
    waiting: snapshot.pending.filter((l) => l.name.startsWith(LEADER_LOCK)).length,
  }
}

/** Who is in the election right now, as any tab of the browser sees it. */
export async function topology(page: Page): Promise<Topology> {
  return readTopology(await locks(page))
}

function tributaryWorker(page: Page): Worker | undefined {
  return page.workers().find((w) => /tributary-worker/.test(w.url()))
}

/**
 * The node id of `page`'s own Tributary worker.
 *
 * The worker does not publish its id, but locks are reported with the id of
 * the context holding them: take a marker lock from inside the worker and
 * look for the node lock held by the same context.
 */
export async function nodeId(page: Page): Promise<string> {
  let found: string | undefined
  await expect(async () => {
    const worker = tributaryWorker(page)
    expect(worker, 'the tab has started its Tributary worker').toBeTruthy()
    const marker = `e2e-marker:${randomUUID()}`
    await worker!.evaluate((name) => {
      void navigator.locks.request(name, () => new Promise(() => {}))
    }, marker)
    await expect(async () => {
      const snapshot = await locks(page)
      const mine = snapshot.held.find((l) => l.name === marker)
      expect(mine, 'marker lock is held').toBeTruthy()
      const node = snapshot.held.find((l) => l.name.startsWith(NODE_LOCK) && l.clientId === mine!.clientId)
      expect(node, 'the worker holds its node lock').toBeTruthy()
      found = node!.name.slice(node!.name.lastIndexOf(':') + 1)
    }).toPass({ timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
  return found!
}

/**
 * Waits until the election has settled with exactly the given tabs in it:
 * one leader among them and everyone else queued behind it. Returns the
 * leader and the followers.
 */
export async function expectElection(tabs: Page[]): Promise<{ leader: Page; followers: Page[]; topology: Topology }> {
  let result: { leader: Page; followers: Page[]; topology: Topology } | undefined
  await expect(async () => {
    const ids = await Promise.all(tabs.map((tab) => nodeId(tab)))
    const seen = await topology(tabs[0])
    expect(seen.nodes, 'one node per open tab').toEqual([...ids].sort())
    expect(seen.leader, 'a leader is elected').not.toBeNull()
    expect(ids, 'the leader is one of the open tabs').toContain(seen.leader)
    expect(seen.waiting, 'every other node is waiting to take over').toBe(tabs.length - 1)
    const leader = tabs[ids.indexOf(seen.leader!)]
    result = { leader, followers: tabs.filter((tab) => tab !== leader), topology: seen }
  }).toPass({ timeout: 60_000 })
  return result!
}

// ---------------------------------------------------------------------------
// Looking into the shared database
// ---------------------------------------------------------------------------

export interface LibraryState {
  /** Names in the library's local (unsynced) migration table; null if it has none yet. */
  localMigrations: string[] | null
  /** Names in the library's synced migration table; null if it has none yet. */
  syncedMigrations: string[] | null
}

export interface DatabaseState {
  home: string | null
  /** Every stream the database tracks, by stream id. */
  libraries: Record<string, LibraryState>
}

/**
 * Reads migration state straight from the shared database, through a
 * short-lived extra worker in `page` that joins the election as a follower
 * and asks whoever is leader.
 */
export async function databaseState(page: Page): Promise<DatabaseState> {
  const worker = tributaryWorker(page)
  if (!worker) throw new Error('the tab has no Tributary worker to copy the script URL from')
  const { db } = await topology(page)
  if (!db) throw new Error('no Tributary node is running in this browser')
  const { functionsUrl, anonKey } = stack()

  return await page.evaluate(async ({ url, db, apiUrl, apiKey }) => {
    const probe = new Worker(url, { type: 'module', name: 'e2e-probe' })
    let nextId = 1
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
    let closed: () => void = () => {}
    probe.addEventListener('message', (ev) => {
      const msg = ev.data
      if (msg?.k === 'closed') closed()
      if (msg?.k !== 'res') return
      const waiter = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.ok) waiter?.resolve(msg.value)
      else waiter?.reject(new Error(`${msg.error?.name}: ${msg.error?.message}`))
    })
    const call = (method: string, ...args: unknown[]) => new Promise<any>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      probe.postMessage({ k: 'req', id, method, args })
    })
    const names = async (schema: string, table: string): Promise<string[] | null> => {
      try {
        const res = await call('local.query', schema, `SELECT name FROM "${table}" ORDER BY name`)
        return res.rows.map((r: { name: string }) => r.name)
      } catch {
        return null // the table does not exist (yet)
      }
    }

    probe.postMessage({ k: 'init', name: db, config: { apiUrl, apiKey } })
    try {
      const state: { home: string | null; libraries: Record<string, any> } = {
        home: await call('client.getHomeStream'),
        libraries: {},
      }
      for (const id of (await call('client.list')) as string[]) {
        const local = await call('client.getLocal', 'scribe', id)
        state.libraries[id] = local
          ? {
              localMigrations: await names(local.rawSchemaName, 'local_migrations'),
              syncedMigrations: await names(local.rawSchemaName, 'migrations'),
            }
          : { localMigrations: null, syncedMigrations: null }
      }
      return state
    } finally {
      const done = new Promise<void>((resolve) => (closed = resolve))
      probe.postMessage({ k: 'close' })
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 5_000))])
      probe.terminate()
    }
  }, { url: worker.url(), db, apiUrl: functionsUrl, apiKey: anonKey })
}

// ---------------------------------------------------------------------------
// Deploys
// ---------------------------------------------------------------------------

/**
 * Deploys a build to this browser: every page load from now on gets it, while
 * tabs that are already open keep running what they loaded.
 */
export async function deploy(target: Page | BrowserContext, build: Build): Promise<void> {
  const context = 'context' in target ? target.context() : target
  await context.addCookies([{ name: BUILD_COOKIE, value: build, url: stack().appUrl }])
}

/** Which build the tab is running. */
export async function buildOf(page: Page): Promise<Build> {
  return (await page.evaluate(() => document.documentElement.dataset.scribeBuild)) === 'future' ? 'future' : 'current'
}

// ---------------------------------------------------------------------------
// Scenario building blocks
// ---------------------------------------------------------------------------

export interface Seeded {
  user: TestUser
  /** The first tab: onboarded, with the library open. */
  first: Page
  libraryUrl: string
  /** Notes added so far, in order; see writeNote(). */
  notes: Note[]
}

export interface Note {
  title: string
  body: string
  url: string
}

/** A new user with one library holding one note, in a fresh browser. */
export async function seed(newDevice: (label?: string) => Promise<Page>): Promise<Seeded> {
  const user = await createUser()
  const first = await newDevice()
  await onboard(first, user)
  await createLibrary(first, LIBRARY)
  const seeded: Seeded = { user, first, libraryUrl: first.url(), notes: [] }
  await writeNote(first, seeded, 'Seed Note')
  return seeded
}

export const LIBRARY = 'Shared Library'

/** Adds a note to the seeded library from `page` and remembers it. */
export async function writeNote(page: Page, seeded: Seeded, title: string): Promise<Note> {
  const body = `Body of ${title}.`
  await page.goto(seeded.libraryUrl)
  await expect(page.getByRole('button', { name: 'Edit collection' })).toHaveText(LIBRARY, { timeout: 60_000 })
  await addNote(page, `# ${title}\n\n${body}`)
  const note = { title, body, url: page.url() }
  seeded.notes.push(note)
  return note
}

/** Checks that `page` can open every note written so far (or the ones given). */
export async function expectNotes(page: Page, seeded: Seeded, notes: Note[] = seeded.notes): Promise<void> {
  for (const note of notes) {
    await page.goto(note.url)
    await expect(page.getByText(note.body)).toBeVisible({ timeout: 60_000 })
  }
}

/**
 * Checks that every note written so far reached the server: a browser that
 * has never seen the account signs in and has to find them all.
 */
export async function expectNotesOnServer(
  newDevice: (label?: string) => Promise<Page>,
  seeded: Seeded,
): Promise<Page> {
  const other = await newDevice('fresh device')
  await login(other, seeded.user)
  await other.getByText(LIBRARY).first().click()
  for (const note of seeded.notes) {
    await expect(other.getByText(note.title).first()).toBeVisible({ timeout: 60_000 })
  }
  return other
}

/** Signs out through the account menu. */
export async function signOut(page: Page): Promise<void> {
  await page.goto(stack().appUrl)
  await page.getByRole('button', ACCOUNT_MENU).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
}

/** Wipes the account's local data through the account menu ("Clear"). */
export async function clearAccount(page: Page): Promise<void> {
  await page.goto(stack().appUrl)
  await page.getByRole('button', ACCOUNT_MENU).click()
  await page.getByRole('button', { name: 'Clear' }).click()
}

/** Signs in on the login screen the tab is already showing, without loading the page again. */
export async function signInHere(page: Page, user: Pick<TestUser, 'email' | 'password'>): Promise<void> {
  await page.locator('input[type=email]').fill(user.email)
  await page.locator('input[type=password]').fill(user.password)
  await page.locator('button[type=submit]').click()
  await expectAppReady(page)
}

export async function expectLoginScreen(page: Page): Promise<void> {
  await expect(page.locator('input[type=email]')).toBeVisible()
}

/** Names of the local databases this browser holds for the app. */
export async function localDatabases(page: Page): Promise<string[]> {
  return await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name ?? '').sort())
}

/**
 * Reloads `page` onto `build`, which must be the deployed one.
 *
 * The app is a PWA: a page load is answered from the service worker's cache,
 * and a deploy only reaches the browser when the service worker next checks
 * for an update, installs the new build and takes over. A real browser does
 * that check some time after a navigation; ask for it now and wait for it, so
 * the reload that follows is served the new build.
 */
export async function reloadOnto(page: Page, build: Build): Promise<void> {
  await expect(async () => {
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration()
      if (!registration) return
      await registration.update()
      while (registration.installing || registration.waiting) await new Promise((r) => setTimeout(r, 50))
    })
    await page.reload()
    expect(await buildOf(page)).toBe(build)
  }).toPass({ timeout: 60_000, intervals: [1_000, 2_000, 5_000] })
  await expectAppReady(page)
}

/** Opens a tab that runs `build`, which must be the deployed one. */
export async function openTabOn(from: Page | BrowserContext, build: Build, url?: string): Promise<Page> {
  const page = await openTab(from, url)
  if ((await buildOf(page)) !== build) await reloadOnto(page, build)
  return page
}
