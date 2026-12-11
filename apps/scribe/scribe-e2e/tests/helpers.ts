// Shared fixtures and app actions for the scribe end-to-end tests.
//
// Every test signs up its own user against the local stack, and every
// "device" is a separate browser context (its own IndexedDB / PGlite), so
// tests never share state and multi-device sync is tested for real.
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readEnv } from '../scripts/stack.mjs'

export { expect }

export interface StackEnv {
  apiUrl: string
  functionsUrl: string
  dbUrl: string
  mailpitUrl: string
  anonKey: string
  serviceRoleKey: string
  appUrl: string
}

export const stack = (): StackEnv => readEnv()

export interface TestUser {
  id: string
  email: string
  password: string
  /** One-time link that opens the app's set-password page (the real onboarding path). */
  recoveryLink: string
}

async function adminRequest(path: string, body: unknown): Promise<any> {
  const { apiUrl, serviceRoleKey } = stack()
  const res = await fetch(`${apiUrl}/auth/v1/admin/${path}`, {
    method: 'POST',
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  if (!res.ok) throw new Error(`admin ${path} failed (${res.status}): ${JSON.stringify(json)}`)
  return json
}

/**
 * Creates a user the way production does: an admin creates the account and
 * generates a recovery link (see scribe-react/bin/generate-recovery-link.js).
 * The user then sets a password in the app, which also creates their home
 * library. Signing users up with a password directly would skip that step.
 */
export async function createUser(): Promise<TestUser> {
  const email = `e2e-${randomUUID()}@example.test`
  const user = await adminRequest('users', { email, email_confirm: true })
  const link = await adminRequest('generate_link', { type: 'recovery', email, redirect_to: stack().appUrl })
  return { id: user.id, email, password: `pw-${randomUUID()}`, recoveryLink: link.action_link }
}

/** Requests to the local stack that are expected to fail. */
function isExpectedFailure(method: string, url: string, status: number): boolean {
  // A brand-new stream has no entries yet, so its first `latest` lookup 404s.
  return status === 404 && method === 'GET' && /\/functions\/v1\/stream\/[^/]+\/latest$/.test(url)
}

/** Watches a browser context for console errors, page errors and failed stack requests. */
function guard(context: BrowserContext, label: string, problems: string[]): void {
  const { apiUrl } = stack()
  context.on('console', (msg) => {
    // Failed requests are reported (and filtered) by the response handler below.
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) {
      problems.push(`[${label}] console.error: ${msg.text().split('\n')[0]}`)
    }
  })
  context.on('weberror', (err) => problems.push(`[${label}] uncaught: ${err.error().message}`))
  context.on('response', (res) => {
    const req = res.request()
    if (res.status() >= 400 && res.url().startsWith(apiUrl) && !isExpectedFailure(req.method(), res.url(), res.status())) {
      problems.push(`[${label}] HTTP ${res.status()} ${req.method()} ${res.url()}`)
    }
  })
}

interface Fixtures {
  /** Opens the app in a fresh browser context: a new "device" with empty local storage. */
  newDevice: (label?: string) => Promise<Page>
  /** Lets one test declare problems it expects (matched against the problem text). */
  allowProblem: (pattern: RegExp) => void
  _problems: { found: string[]; allowed: RegExp[] }
}

export const test = base.extend<Fixtures>({
  _problems: async ({}, use) => {
    await use({ found: [], allowed: [] })
  },

  allowProblem: async ({ _problems }, use) => {
    await use((pattern) => {
      _problems.allowed.push(pattern)
    })
  },

  newDevice: async ({ browser, _problems }, use, testInfo) => {
    const devices: { label: string; context: BrowserContext; page: Page }[] = []
    const problems = _problems.found

    await use(async (label = `device ${String.fromCharCode(65 + devices.length)}`) => {
      const context = await browser.newContext()
      guard(context, label, problems)
      const page = await context.newPage()
      devices.push({ label, context, page })
      return page
    })

    if (testInfo.status !== testInfo.expectedStatus) {
      for (const { label, page } of devices) {
        if (page.isClosed()) continue
        const body = await page.screenshot({ fullPage: true }).catch(() => null)
        if (body) await testInfo.attach(`${label}.png`, { body, contentType: 'image/png' })
      }
    }
    for (const { context } of devices) await context.close()
    const unexpected = problems.filter((p) => !_problems.allowed.some((re) => re.test(p)))
    expect(unexpected, 'unexpected console errors or failed requests').toEqual([])
  },
})

// ---------------------------------------------------------------------------
// App actions
// ---------------------------------------------------------------------------

/** Follows the user's recovery link and sets their password (creates the home library). */
export async function onboard(page: Page, user: TestUser): Promise<void> {
  await page.goto(user.recoveryLink)
  const passwords = page.locator('input[type=password]')
  await expect(page.getByRole('heading', { name: 'Set Your Password' })).toBeVisible()
  await passwords.nth(0).fill(user.password)
  await passwords.nth(1).fill(user.password)
  await page.getByRole('button', { name: 'Set Password' }).click()
  await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
}

/** Signs in through the login screen. */
export async function login(page: Page, user: Pick<TestUser, 'email' | 'password'>): Promise<void> {
  await page.goto(stack().appUrl)
  await page.locator('input[type=email]').fill(user.email)
  await page.locator('input[type=password]').fill(user.password)
  await page.locator('button[type=submit]').click()
  await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
}

/** Creates a library from the home page and waits until it is open. */
export async function createLibrary(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /create new library/i }).first().click()
  await page.getByPlaceholder('Library name').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Open menu' })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('button', { name: 'Edit collection' })).toHaveText(name)
}

/** Replaces everything in the CodeMirror editor with `markdown`. */
async function setEditorContent(page: Page, markdown: string): Promise<void> {
  const editor = page.locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type(markdown)
}

/** Adds a note to the open library and waits for its view page. */
export async function addNote(page: Page, markdown: string): Promise<void> {
  await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('link', { name: 'Add Note' }).click()
  await expect(page.locator('.cm-content')).toBeVisible()
  await setEditorContent(page, markdown)
  await page.getByRole('button', { name: 'Add Note' }).click()
  await expect(page).not.toHaveURL(/\+note$/)
  await expect(page.getByRole('link', { name: 'Edit' })).toBeVisible()
}

/**
 * Edits the open note. Waits for the editor to show `currentText` before
 * typing: right after a library is created, the editor shows the new-note
 * template until the sync loop's next pass, and typing earlier would race it.
 */
export async function editNote(page: Page, currentText: string, markdown: string): Promise<void> {
  await page.getByRole('link', { name: 'Edit' }).click()
  await expect(page.locator('.cm-content')).toContainText(currentText, { timeout: 60_000 })
  await setEditorContent(page, markdown)
  await page.getByRole('button', { name: 'Update Note' }).click()
  await expect(page).not.toHaveURL(/&edit$/)
}

// ---------------------------------------------------------------------------
// Worker-mode helpers
// ---------------------------------------------------------------------------

/**
 * Opens the app in another tab of the same device (same browser context, so
 * the same IndexedDB). In worker mode every tab starts a Tributary worker and
 * the tabs elect one leader that owns the database; the first tab opened is
 * the leader until it closes.
 */
export async function openTab(existing: Page, url: string = stack().appUrl): Promise<Page> {
  const page = await existing.context().newPage()
  await page.goto(url)
  return page
}

/** Goes to the home page (the library list) and waits for it. */
export async function goHome(page: Page): Promise<void> {
  await page.goto(`${stack().appUrl}#/`)
  await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
}

/** Opens a library from the home page. */
export async function openLibrary(page: Page, name: string): Promise<void> {
  await page.getByRole('heading', { name, level: 4 }).click()
  await expect(page.getByRole('button', { name: 'Edit collection' })).toHaveText(name, { timeout: 60_000 })
}

/** Signs out through the account menu and waits for the login screen. */
export async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Account menu' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.locator('input[type=email]')).toBeVisible({ timeout: 60_000 })
}

/**
 * Counts the requests a device makes to the stream edge function during
 * `ms` milliseconds. Requests made by the Tributary worker are included.
 */
export async function countStreamRequests(page: Page, ms: number): Promise<number> {
  let count = 0
  const onRequest = (req: { url(): string }) => {
    if (req.url().includes('/functions/v1/stream')) count++
  }
  page.context().on('request', onRequest)
  await page.waitForTimeout(ms)
  page.context().off('request', onRequest)
  return count
}

/** Number of stream entries the user has uploaded (service role, bypasses RLS). */
export async function serverBlobCount(ownerId: string): Promise<number> {
  const { apiUrl, serviceRoleKey } = stack()
  const res = await fetch(`${apiUrl}/rest/v1/blobs?select=owner_id&owner_id=eq.${ownerId}`, {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, Prefer: 'count=exact' },
  })
  if (!res.ok) throw new Error(`blob count failed (${res.status})`)
  return Number(res.headers.get('content-range')?.split('/')[1] ?? NaN)
}

/** In-app navigation (hash router): changes the route without reloading the page. */
export async function navigate(page: Page, url: string): Promise<void> {
  await page.evaluate((hash) => { window.location.hash = hash }, new URL(url).hash)
}

/** The library URL (note list) for a page that is somewhere inside a library. */
export function libraryUrlOf(page: Page): string {
  return page.url().replace(/(#\/(?:pk|n)\/[^/]+\/).*$/, '$1')
}

/**
 * KNOWN BUG (worker mode): when a device signs in to an account that already
 * has data, the home page and the worker's sync companion both run
 * localMigrations() on the home library at the same time. migrate() is
 * check-then-insert, so the loser fails with a duplicate key and the home
 * page logs "Failed to fetch home data". worker-known-bugs.spec.ts tracks it;
 * tests about something else that sign in on a second device allow it.
 */
export const MIGRATION_RACE = /Failed to fetch home data: error: duplicate key value violates unique constraint "local_migrations_pkey"/

/**
 * KNOWN BUG (worker mode): signing out closes the worker connection, and the
 * auth listener then tries to hand the now-empty token to it. Tracked in
 * worker-known-bugs.spec.ts; tests about something else that sign out allow it.
 */
export const AUTH_PUSH_AFTER_CLOSE = /Failed to pass auth token to worker: Error: Tributary worker connection is closed/
