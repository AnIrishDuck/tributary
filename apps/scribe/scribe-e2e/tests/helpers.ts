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
  /** Lifetime of an access token in seconds. */
  jwtExpiry?: number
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
// Auth helpers
// ---------------------------------------------------------------------------

/** Signs out through the account menu (only on the home page) and waits for the login screen. */
export async function logout(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Account menu' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.locator('input[type=email]')).toBeVisible({ timeout: 30_000 })
}

/**
 * Fills in and submits the login form on a page that already shows it, then
 * goes to the home page (the form can come up on any route).
 */
export async function submitLogin(page: Page, user: Pick<TestUser, 'email' | 'password'>): Promise<void> {
  await page.locator('input[type=email]').fill(user.email)
  await page.locator('input[type=password]').fill(user.password)
  await page.locator('button[type=submit]').click()
  await expect(page.locator('input[type=email]')).toBeHidden({ timeout: 30_000 })
  await goHome(page)
}

/** Goes to the home page without reloading (a reload would restart the tab's worker). */
export async function goHome(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.location.hash = '#/'
  })
  await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
}

/** From a note's page, goes back to its library (where notes are added) without reloading. */
export async function backToLibrary(page: Page): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name: '/', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Open menu' })).toBeVisible({ timeout: 30_000 })
}

/** Fills in the new-note editor and presses "Add Note", without waiting for the outcome. */
export async function submitNote(page: Page, markdown: string): Promise<void> {
  await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('link', { name: 'Add Note' }).click()
  await expect(page.locator('.cm-content')).toBeVisible()
  await setEditorContent(page, markdown)
  await page.getByRole('button', { name: 'Add Note' }).click()
}

/** Opens another tab in the same browser profile as `page` (shared storage, shared database). */
export async function newTab(page: Page): Promise<Page> {
  const tab = await page.context().newPage()
  await tab.goto(stack().appUrl)
  return tab
}

export interface StoredSession {
  access_token: string
  refresh_token: string
  expires_at: number
  user: { id: string; email: string }
}

/** The Supabase session this browser profile has persisted, or null when signed out. */
export async function storedSession(page: Page): Promise<StoredSession | null> {
  return page.evaluate(() => {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!
      if (/^sb-.*-auth-token$/.test(key)) return JSON.parse(localStorage.getItem(key)!)
    }
    return null
  })
}

function jwtClaims(token: string): { sub?: string; exp?: number; role?: string } {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
  } catch {
    return {}
  }
}

export interface SeenRequest {
  method: string
  url: string
  status: number
  /** `sub` of the bearer token the request carried (undefined for the anon key). */
  sub?: string
  /** Seconds the bearer token had left when the response arrived (negative: expired). */
  tokenTtl?: number
  token?: string
  at: number
}

/**
 * Records every request this browser profile makes to the edge functions,
 * with whose token it carried. Requests made by a tab's worker are included.
 */
export function watchFunctionRequests(context: BrowserContext): SeenRequest[] {
  const seen: SeenRequest[] = []
  const { functionsUrl } = stack()
  context.on('response', async (res) => {
    const req = res.request()
    if (!res.url().startsWith(functionsUrl) || req.method() === 'OPTIONS') return
    const headers = await req.allHeaders().catch(() => ({}) as Record<string, string>)
    const token = headers['authorization']?.replace(/^Bearer /, '')
    const claims = token ? jwtClaims(token) : {}
    seen.push({
      method: req.method(),
      url: res.url().slice(functionsUrl.length),
      status: res.status(),
      sub: claims.sub,
      tokenTtl: claims.exp !== undefined ? claims.exp - Date.now() / 1000 : undefined,
      token,
      at: Date.now(),
    })
  })
  return seen
}

/** True for a stream entry upload (the write path; always made by the worker). */
export const isUpload = (r: SeenRequest): boolean => r.method === 'POST' && /^\/stream\/[^/]+$/.test(r.url)

async function restSelect(query: string): Promise<any[]> {
  const { apiUrl, serviceRoleKey } = stack()
  const res = await fetch(`${apiUrl}/rest/v1/${query}`, {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
  })
  if (!res.ok) throw new Error(`rest ${query} failed (${res.status}): ${await res.text()}`)
  return res.json()
}

/** How many stream entries the server holds that `userId` uploaded (service role, bypasses RLS). */
export async function serverEntryCount(userId: string): Promise<number> {
  return (await restSelect(`blobs?select=id&owner_id=eq.${userId}`)).length
}

/** Waits until the server holds more than `before` entries uploaded by `userId`. */
export async function expectUploaded(userId: string, before: number): Promise<number> {
  let count = before
  await expect(async () => {
    count = await serverEntryCount(userId)
    expect(count).toBeGreaterThan(before)
  }).toPass({ timeout: 45_000 })
  return count
}

/**
 * Revokes every session the user has, as "sign out" on another device does
 * (the app signs out with Supabase's default global scope). Access tokens
 * already handed out stop being accepted by the edge functions, and refresh
 * tokens stop working.
 */
export async function revokeSessions(accessToken: string): Promise<void> {
  const { apiUrl, anonKey } = stack()
  const res = await fetch(`${apiUrl}/auth/v1/logout?scope=global`, {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: `Bearer ${accessToken}` },
  })
  if (!res.ok) throw new Error(`revoking sessions failed (${res.status}): ${await res.text()}`)
}
