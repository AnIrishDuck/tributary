// Access-token expiry and refresh with the Tributary worker.
//
// The worker holds the server connection but cannot refresh a token itself:
// tabs push each new token to it, and when its token is rejected it asks the
// tabs for a fresh one. These tests need access tokens that really expire
// while a test runs, so they only run against a stack started with a short
// token lifetime:
//
//   E2E_JWT_EXPIRY=100 make e2e-up && make e2e-run
//
// (The lifetime has to stay above 90s: below that the Supabase client treats
// every token as about to expire and refreshes it on every call.)
//
// A browser stops refreshing the session while its tab is hidden, which is
// how a worker ends up with an expired token in practice. Headless Chromium
// has no hidden tabs, so `setHidden` flips what the page reports.
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import {
  test, expect, stack, createUser, onboard, login, newTab, createLibrary, addNote, backToLibrary,
  storedSession, watchFunctionRequests, isUpload, serverEntryCount, expectUploaded,
  type SeenRequest, type TestUser,
} from './helpers'

const jwtExpiry: number = stack().jwtExpiry ?? 3600
test.skip(jwtExpiry > 300, 'needs short-lived access tokens: start the stack with E2E_JWT_EXPIRY=100')
test.setTimeout((jwtExpiry * 2 + 180) * 1000)

const unique = (prefix: string) => `${prefix} ${randomUUID().slice(0, 8)}`

async function userWithLibrary(page: Page): Promise<{ user: TestUser; library: string; entries: number }> {
  const user = await createUser()
  await onboard(page, user)
  const library = unique('Library')
  await createLibrary(page, library)
  const before = await serverEntryCount(user.id)
  await addNote(page, '# First Note\n\nfirst body')
  const entries = await expectUploaded(user.id, before)
  await backToLibrary(page)
  return { user, library, entries }
}

/** Makes the page report itself hidden (or visible again), as switching tabs would. */
async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  }, hidden)
}

/** Seconds until the access token this profile has stored expires (negative: expired). */
async function storedTokenTtl(page: Page): Promise<number> {
  const session = await storedSession(page)
  return session ? session.expires_at - Date.now() / 1000 : NaN
}

/** Waits until the stored access token has been expired for a couple of seconds. */
async function waitForStoredTokenToExpire(page: Page): Promise<void> {
  await expect
    .poll(() => storedTokenTtl(page), { timeout: (jwtExpiry + 30) * 1000, intervals: [1_000] })
    .toBeLessThan(-2)
}

const summary = (requests: SeenRequest[]) =>
  requests.map((r) => `${r.method} ${r.url.slice(0, 24)} ${r.status} ttl=${r.tokenTtl?.toFixed(0)}`)

test('while a tab stays visible the worker is always handed a live token', async ({ newDevice }) => {
  const page = await newDevice()
  const seen = watchFunctionRequests(page.context())
  const { user, entries } = await userWithLibrary(page)

  // Two full token lifetimes: every token the worker started with has expired.
  await page.waitForTimeout(jwtExpiry * 2 * 1000)
  const stale = seen.filter((r) => r.tokenTtl !== undefined && r.tokenTtl <= 0)
  expect(summary(stale), 'requests sent with an expired token').toEqual([])
  expect(new Set(seen.map((r) => r.token)).size, 'distinct tokens the app used').toBeGreaterThan(2)

  const idleUntil = Date.now()
  await addNote(page, '# Much Later\n\nwritten two token lifetimes in')
  await expectUploaded(user.id, entries)
  const uploads = seen.filter((r) => isUpload(r) && r.at >= idleUntil)
  expect(summary(uploads.filter((r) => r.status !== 200))).toEqual([])
})

test('a write made after the token expired in a hidden tab is retried with a fresh token', async ({ newDevice, allowProblem }) => {
  // Known bug (see README), also on main before the worker: saving reads the
  // stream before it uploads, and only the upload asks for a fresh token when
  // it is rejected. The read fails with "401 - Invalid JWT" and the save with it.
  test.fail()
  // The first attempt carries the expired token and is rejected; that is the behaviour under test.
  allowProblem(/HTTP 401 (GET|POST) .*\/functions\/v1\/stream\//)
  const page = await newDevice()
  const seen = watchFunctionRequests(page.context())
  const { user, entries } = await userWithLibrary(page)

  await setHidden(page, true)
  await waitForStoredTokenToExpire(page)
  const expiredAt = Date.now()

  await addNote(page, '# Written On A Stale Token\n\nthe worker has to ask the tab for a new one')
  await expectUploaded(user.id, entries)

  const after = seen.filter((r) => r.at >= expiredAt)
  const rejected = after.filter((r) => r.status === 401)
  const accepted = after.filter((r) => isUpload(r) && r.status === 200)
  expect(rejected.length, `requests: ${summary(after).join(' | ')}`).toBeGreaterThan(0)
  expect(accepted.length).toBeGreaterThan(0)
  expect(accepted.every((r) => r.sub === user.id && r.tokenTtl! > 0)).toBe(true)
  expect(await storedTokenTtl(page)).toBeGreaterThan(0)
})

test('a hidden tab whose token expired catches up when it becomes visible again', async ({ newDevice, allowProblem }) => {
  // What the hidden tab's background sync does with its expired token is reported below, not judged here.
  allowProblem(/HTTP 401 GET .*\/functions\/v1\/stream\//)
  const a = await newDevice('device A')
  const seen = watchFunctionRequests(a.context())
  const { user, library } = await userWithLibrary(a)

  await setHidden(a, true)
  await waitForStoredTokenToExpire(a)
  const expiredAt = Date.now()

  // Meanwhile the user writes on another device.
  const b = await newDevice('device B')
  await login(b, user)
  await b.getByText(library).first().click()
  await expect(b.getByRole('button', { name: 'Open menu' })).toBeVisible({ timeout: 60_000 })
  await addNote(b, '# Written Elsewhere\n\nwhile device A was in the background')

  // Give A's background sync (every 30s while hidden) a chance to run on the expired token.
  await a.waitForTimeout(35_000)
  const whileHidden = seen.filter((r) => r.at >= expiredAt)
  const report = summary(whileHidden).join(' | ') || 'no requests'
  test.info().annotations.push({ type: 'hidden-tab sync on an expired token', description: report })
  console.log(`hidden-tab sync on an expired token: ${report}`)

  await setHidden(a, false)
  await expect.poll(() => storedTokenTtl(a), { timeout: 30_000 }).toBeGreaterThan(0)
  await expect(a.getByText('Written Elsewhere').first()).toBeVisible({ timeout: 60_000 })

  const shownAt = Date.now()
  await addNote(a, '# Back In Front\n\nwritten after returning to the tab')
  const uploads = seen.filter((r) => isUpload(r) && r.at >= shownAt)
  expect(summary(uploads.filter((r) => r.status !== 200))).toEqual([])
})

test('a tab that takes over the database long after it opened writes with a current token', async ({ newDevice }) => {
  const tab1 = await newDevice()
  const seen = watchFunctionRequests(tab1.context())
  const { user, library, entries } = await userWithLibrary(tab1)
  const tab2 = await newTab(tab1)
  await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })
  const tokenAtOpen = (await storedSession(tab2))!.access_token

  // Outlive the token the second tab's worker was configured with when it opened.
  await tab2.waitForTimeout((jwtExpiry + 5) * 1000)
  expect((await storedSession(tab2))!.access_token).not.toBe(tokenAtOpen)

  await tab1.close()
  const closedAt = Date.now()
  await tab2.getByText(library).first().click()
  await expect(tab2.getByRole('button', { name: 'Open menu' })).toBeVisible({ timeout: 60_000 })
  await addNote(tab2, '# After A Late Hand-over\n\nwritten by the tab that took over')
  await expectUploaded(user.id, entries)

  const after = seen.filter((r) => r.at >= closedAt)
  expect(summary(after.filter((r) => r.tokenTtl !== undefined && r.tokenTtl <= 0)), 'requests sent with an expired token').toEqual([])
  expect(summary(after.filter((r) => r.status === 401))).toEqual([])
  expect(after.filter(isUpload).every((r) => r.sub === user.id && r.status === 200)).toBe(true)
})
