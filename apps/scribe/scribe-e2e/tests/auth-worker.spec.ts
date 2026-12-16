// Auth and re-auth with the Tributary worker: the database, the server
// connection and background sync live in a worker shared by every tab, and
// the worker only ever learns about the signed-in user through the tabs.
// These tests check that it always acts as the right user, stops when the
// user signs out, and recovers when the user signs back in.
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import {
  test, expect, stack, createUser, onboard, login, submitLogin, logout, goHome, newTab,
  createLibrary, addNote, submitNote, backToLibrary, storedSession, watchFunctionRequests, isUpload,
  serverEntryCount, expectUploaded, revokeSessions, type SeenRequest, type TestUser,
} from './helpers'

const unique = (prefix: string) => `${prefix} ${randomUUID().slice(0, 8)}`

/** A user who has onboarded on `page` and has one library with one note, all uploaded. */
async function userWithLibrary(page: Page): Promise<{ user: TestUser; library: string; entries: number }> {
  const user = await createUser()
  await onboard(page, user)
  const library = unique('Library')
  await createLibrary(page, library)
  const before = await serverEntryCount(user.id)
  await addNote(page, `# First Note\n\nfirst body`)
  const entries = await expectUploaded(user.id, before)
  await backToLibrary(page)
  return { user, library, entries }
}

async function openLibrary(page: Page, library: string): Promise<void> {
  await page.getByText(library).first().click()
  await expect(page.getByRole('button', { name: 'Open menu' })).toBeVisible({ timeout: 60_000 })
}

/** Uploads seen since `since` (ms epoch). */
const uploadsSince = (seen: SeenRequest[], since: number) => seen.filter((r) => isUpload(r) && r.at >= since)

/** Names of this profile's IndexedDB databases (retried: the page may be mid-reload). */
async function databaseNames(page: Page): Promise<string[]> {
  let names: string[] = []
  await expect(async () => {
    names = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name ?? ''))
  }).toPass({ timeout: 15_000 })
  return names
}

test.describe('one tab', () => {
  test('a reload keeps the user signed in and the restarted worker writes as them', async ({ newDevice }) => {
    const page = await newDevice()
    const seen = watchFunctionRequests(page.context())
    const { user, entries } = await userWithLibrary(page)

    await page.reload()
    await expect(page.getByRole('button', { name: 'Open menu' })).toBeVisible({ timeout: 60_000 })
    const reloadedAt = Date.now()
    await addNote(page, '# After Reload\n\nwritten after a reload')
    await expectUploaded(user.id, entries)

    const uploads = uploadsSince(seen, reloadedAt)
    expect(uploads.length).toBeGreaterThan(0)
    expect(uploads.every((r) => r.sub === user.id && r.status === 200)).toBe(true)
  })

  test('signing out stops the worker and all traffic made as the user', async ({ newDevice }) => {
    const page = await newDevice()
    const seen = watchFunctionRequests(page.context())
    const { user } = await userWithLibrary(page)

    await goHome(page)
    await logout(page)
    const loggedOutAt = Date.now()

    expect(await storedSession(page)).toBeNull()
    await expect.poll(() => page.workers().length).toBe(0)
    // Background sync polls every few seconds; give it time to show itself.
    await page.waitForTimeout(8_000)
    const late = seen.filter((r) => r.at > loggedOutAt + 500)
    expect(late.filter((r) => r.sub === user.id)).toEqual([])
    expect(late).toEqual([])
  })

  test('signing back in finds the local data and writes as the user again', async ({ newDevice }) => {
    const page = await newDevice()
    const seen = watchFunctionRequests(page.context())
    const { user, library, entries } = await userWithLibrary(page)

    await goHome(page)
    await logout(page)
    await submitLogin(page, user)
    const signedInAt = Date.now()

    await expect(page.getByText(library).first()).toBeVisible()
    await openLibrary(page, library)
    await expect(page.getByText('First Note').first()).toBeVisible()
    await addNote(page, '# Second Session\n\nwritten after signing back in')
    await expectUploaded(user.id, entries)
    expect(uploadsSince(seen, signedInAt).every((r) => r.sub === user.id && r.status === 200)).toBe(true)
  })

  test('signing out straight after a write does not lose it', async ({ newDevice }) => {
    const user = await createUser()
    const page = await newDevice()
    await onboard(page, user)
    const library = unique('Library')
    await createLibrary(page, library)
    await addNote(page, '# Hasty Note\n\nsigned out right after saving')
    // No waiting for the upload: sign out while the worker may still be syncing.
    await goHome(page)
    await logout(page)

    await submitLogin(page, user)
    await openLibrary(page, library)
    await expect(page.getByText('Hasty Note').first()).toBeVisible()

    // Everything has to reach the server: another device sees the note.
    const other = await newDevice('device B')
    await login(other, user)
    await openLibrary(other, library)
    await expect(other.getByText('Hasty Note').first()).toBeVisible({ timeout: 60_000 })
  })

  test('a different user signing in on the same tab gets their own data and their own token', async ({ newDevice }) => {
    // User B already has an account and a library, made on another device.
    const deviceB = await newDevice('device B')
    const b = await userWithLibrary(deviceB)

    const page = await newDevice('device A')
    const seen = watchFunctionRequests(page.context())
    const a = await userWithLibrary(page)

    await goHome(page)
    await logout(page)
    await submitLogin(page, b.user)
    const switchedAt = Date.now()

    await expect(page.getByText(b.library).first()).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText(a.library)).toHaveCount(0)

    const aBefore = await serverEntryCount(a.user.id)
    await openLibrary(page, b.library)
    await addNote(page, '# From The Shared Computer\n\nwritten by B on A\'s browser')
    await expectUploaded(b.user.id, b.entries)

    const after = seen.filter((r) => r.at >= switchedAt)
    expect(after.filter((r) => r.sub === a.user.id)).toEqual([])
    expect(uploadsSince(seen, switchedAt).every((r) => r.sub === b.user.id && r.status === 200)).toBe(true)
    expect(await serverEntryCount(a.user.id)).toBe(aBefore)

    // And back again: A's data is still on this device.
    await goHome(page)
    await logout(page)
    await submitLogin(page, a.user)
    await expect(page.getByText(a.library).first()).toBeVisible()
    await expect(page.getByText(b.library)).toHaveCount(0)
  })
})

test.describe('several tabs', () => {
  test('a second tab is signed in already and writes through the shared worker as the user', async ({ newDevice }) => {
    const tab1 = await newDevice()
    const seen = watchFunctionRequests(tab1.context())
    const { user, library, entries } = await userWithLibrary(tab1)

    const tab2 = await newTab(tab1)
    await expect(tab2.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
    await expect(tab2.getByText(library).first()).toBeVisible()
    const openedAt = Date.now()
    await openLibrary(tab2, library)
    await expect(tab2.getByText('First Note').first()).toBeVisible()
    await addNote(tab2, '# From Tab Two\n\nwritten in the second tab')
    await expectUploaded(user.id, entries)
    expect(uploadsSince(seen, openedAt).every((r) => r.sub === user.id && r.status === 200)).toBe(true)

    // The first tab reads the same database.
    await goHome(tab1)
    await openLibrary(tab1, library)
    await expect(tab1.getByText('From Tab Two').first()).toBeVisible({ timeout: 30_000 })
  })

  test('when the tab that owns the database closes, the other tab takes over and still writes as the user', async ({ newDevice }) => {
    const tab1 = await newDevice()
    const seen = watchFunctionRequests(tab1.context())
    const { user, library, entries } = await userWithLibrary(tab1)

    const tab2 = await newTab(tab1)
    await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })
    await tab1.close()
    const closedAt = Date.now()

    await openLibrary(tab2, library)
    await expect(tab2.getByText('First Note').first()).toBeVisible({ timeout: 60_000 })
    await addNote(tab2, '# After Hand-over\n\nwritten after the first tab closed')
    await expectUploaded(user.id, entries)
    expect(uploadsSince(seen, closedAt).every((r) => r.sub === user.id && r.status === 200)).toBe(true)

    const other = await newDevice('device B')
    await login(other, user)
    await openLibrary(other, library)
    await expect(other.getByText('After Hand-over').first()).toBeVisible({ timeout: 60_000 })
  })

  test('reloading the tab that owns the database leaves both tabs working', async ({ newDevice }) => {
    const tab1 = await newDevice()
    const { user, library, entries } = await userWithLibrary(tab1)
    const tab2 = await newTab(tab1)
    await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    await tab1.reload()
    await expect(tab1.getByRole('button', { name: 'Open menu' })).toBeVisible({ timeout: 60_000 })
    await addNote(tab1, '# Reloaded Leader\n\nwritten by the reloaded tab')
    const afterFirst = await expectUploaded(user.id, entries)

    await openLibrary(tab2, library)
    await expect(tab2.getByText('Reloaded Leader').first()).toBeVisible({ timeout: 30_000 })
    await addNote(tab2, '# New Leader\n\nwritten by the tab that took over')
    await expectUploaded(user.id, afterFirst)
  })

  test('signing in on one tab signs in a tab that was waiting at the login screen', async ({ newDevice }) => {
    const first = await newDevice()
    const { user, library } = await userWithLibrary(first)
    await goHome(first)
    await logout(first)

    const waiting = await newTab(first)
    await expect(waiting.locator('input[type=email]')).toBeVisible()
    await submitLogin(first, user)

    await expect(waiting.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
    await expect(waiting.getByText(library).first()).toBeVisible()
  })

  test('signing out on one tab signs the other out and ends all traffic made as the user', async ({ newDevice }) => {
    const tab1 = await newDevice()
    const seen = watchFunctionRequests(tab1.context())
    const { user, library } = await userWithLibrary(tab1)
    const tab2 = await newTab(tab1)
    await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    await goHome(tab1)
    await logout(tab1)
    const loggedOutAt = Date.now()

    await expect(tab2.locator('input[type=email]')).toBeVisible({ timeout: 30_000 })
    await tab2.waitForTimeout(8_000)
    const late = seen.filter((r) => r.at > loggedOutAt + 1_000)
    expect(late.filter((r) => r.sub === user.id), 'requests made with the signed-out user\'s token').toEqual([])
    expect(late, 'requests made after sign-out').toEqual([])
  })

  test('signing out on one tab stops the worker of the other tab', async ({ newDevice }) => {
    // Known bug (see README): only the tab where "Sign out" was clicked closes
    // its worker. The other tab shows the login screen but keeps its worker,
    // which takes over the signed-out user's database and holds it open.
    test.fail()
    const tab1 = await newDevice()
    const { library } = await userWithLibrary(tab1)
    const tab2 = await newTab(tab1)
    await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    await goHome(tab1)
    await logout(tab1)
    await expect(tab2.locator('input[type=email]')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => tab2.workers().length, { timeout: 10_000 }).toBe(0)
  })

  test('after a sign-out on another tab, the same user can sign back in here and write', async ({ newDevice }) => {
    const tab1 = await newDevice()
    const seen = watchFunctionRequests(tab1.context())
    const { user, library, entries } = await userWithLibrary(tab1)
    const tab2 = await newTab(tab1)
    await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    await goHome(tab1)
    await logout(tab1)
    await expect(tab2.locator('input[type=email]')).toBeVisible({ timeout: 30_000 })

    await submitLogin(tab2, user)
    const signedInAt = Date.now()
    await openLibrary(tab2, library)
    await addNote(tab2, '# Back Again\n\nwritten after signing back in on tab two')
    await expectUploaded(user.id, entries)
    expect(uploadsSince(seen, signedInAt).every((r) => r.sub === user.id && r.status === 200)).toBe(true)
  })

  test('after a sign-out on another tab, a different user signing in here does not get the first user\'s database', async ({ newDevice }) => {
    // Known bug (see README), also on main before the worker: the tab that was
    // signed out from elsewhere keeps its client, so the next user to sign in
    // there is attached to the previous user's local database. They see that
    // user's libraries and not their own.
    test.fail()
    const deviceB = await newDevice('device B')
    const b = await userWithLibrary(deviceB)

    const tab1 = await newDevice('device A')
    const seen = watchFunctionRequests(tab1.context())
    const a = await userWithLibrary(tab1)
    const tab2 = await newTab(tab1)
    await expect(tab2.getByText(a.library).first()).toBeVisible({ timeout: 60_000 })

    await goHome(tab1)
    await logout(tab1)
    await expect(tab2.locator('input[type=email]')).toBeVisible({ timeout: 30_000 })

    await submitLogin(tab2, b.user)
    const switchedAt = Date.now()
    await expect(tab2.getByText(b.library).first()).toBeVisible({ timeout: 20_000 })
    await expect(tab2.getByText(a.library), 'the previous user\'s library is listed').toHaveCount(0)

    const aBefore = await serverEntryCount(a.user.id)
    await openLibrary(tab2, b.library)
    await addNote(tab2, '# B On Tab Two\n\nwritten by B')
    await expectUploaded(b.user.id, b.entries)
    expect(seen.filter((r) => r.at >= switchedAt && r.sub === a.user.id)).toEqual([])
    expect(await serverEntryCount(a.user.id)).toBe(aBefore)
  })
})

test.describe('session ended elsewhere', () => {
  test('when the session is revoked, the next write sends the user to the login screen, and signing in again uploads it', async ({ newDevice, allowProblem }) => {
    // The revoked token is rejected (401) and so is the refresh that follows (400).
    allowProblem(/HTTP 401 /)
    allowProblem(/HTTP 400 POST .*\/auth\/v1\/token/)
    allowProblem(/HTTP 403 .*\/auth\/v1\/(logout|user)/)

    const page = await newDevice()
    const seen = watchFunctionRequests(page.context())
    const { user, library, entries } = await userWithLibrary(page)
    const session = await storedSession(page)
    expect(session).not.toBeNull()

    // "Sign out" on any other device ends every session the user has.
    await revokeSessions(session!.access_token)

    // Saving needs the server, so this save fails; the user has to sign in again.
    allowProblem(/Error saving note: .*401 Unauthorized/)
    await submitNote(page, '# Written While Revoked\n\nthe session was already gone')
    await expect(page.locator('input[type=email]'), 'the login screen').toBeVisible({ timeout: 45_000 })
    expect(await storedSession(page)).toBeNull()
    expect(await serverEntryCount(user.id)).toBe(entries)

    await submitLogin(page, user)
    const signedInAt = Date.now()
    await openLibrary(page, library)
    await expect(page.getByText('First Note').first()).toBeVisible()
    await addNote(page, '# Written After Signing In Again\n\nthe new session works')
    await expectUploaded(user.id, entries)
    expect(uploadsSince(seen, signedInAt).every((r) => r.sub === user.id && r.status === 200)).toBe(true)

    const other = await newDevice('device B')
    await login(other, user)
    await openLibrary(other, library)
    await expect(other.getByText('Written After Signing In Again').first()).toBeVisible({ timeout: 60_000 })
  })

  test('signing out on one device signs out the other device once it next talks to the server', async ({ newDevice, allowProblem }) => {
    allowProblem(/HTTP 401 /)
    allowProblem(/HTTP 400 POST .*\/auth\/v1\/token/)
    allowProblem(/HTTP 403 .*\/auth\/v1\/(logout|user)/)

    const a = await newDevice('device A')
    const { user, library } = await userWithLibrary(a)
    const b = await newDevice('device B')
    await login(b, user)
    await expect(b.getByText(library).first()).toBeVisible({ timeout: 60_000 })
    await logout(b)

    allowProblem(/Error saving note: .*401 Unauthorized/)
    await submitNote(a, '# After The Other Device Left\n\nwritten on A')
    await expect(a.locator('input[type=email]'), 'the login screen on device A').toBeVisible({ timeout: 45_000 })
  })
})

test.describe('encrypted local storage', () => {
  async function enableEncryptedStorage(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Account menu' }).click()
    await page.getByRole('link', { name: 'Account' }).click()
    await page.getByRole('switch').click()
    // The app wipes the plain database and reloads into the unlock screen.
    await expect(page.getByRole('button', { name: 'Unlock' })).toBeVisible({ timeout: 60_000 })
  }

  async function typeUnlockPassword(page: Page, password: string): Promise<void> {
    await page.locator('input[type=password]').fill(password)
    await page.getByRole('button', { name: 'Unlock' }).click()
  }

  /** Unlocks and goes to the home page (the unlock screen comes up on whatever route was open). */
  async function unlock(page: Page, password: string): Promise<void> {
    await typeUnlockPassword(page, password)
    await expect(page.getByRole('button', { name: 'Unlock' })).toBeHidden({ timeout: 30_000 })
    await goHome(page)
  }

  test('the password unlocks the database after a reload, and the worker writes as the user', async ({ newDevice, allowProblem }) => {
    allowProblem(/HTTP 400 POST .*\/auth\/v1\/token/)
    const page = await newDevice()
    const seen = watchFunctionRequests(page.context())
    const { user, library, entries } = await userWithLibrary(page)
    await goHome(page)
    await enableEncryptedStorage(page)

    // A wrong password does not unlock anything.
    await typeUnlockPassword(page, 'not the password')
    await expect(page.getByText('Invalid login credentials')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Unlock' })).toBeVisible()

    await unlock(page, user.password)
    expect((await databaseNames(page)).some((n) => n.includes(`${user.id}-encrypted`))).toBe(true)
    await expect(page.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    // Every reload asks again.
    await page.reload()
    await expect(page.getByRole('button', { name: 'Unlock' })).toBeVisible({ timeout: 60_000 })
    await unlock(page, user.password)
    await expect(page.getByText(library).first()).toBeVisible({ timeout: 60_000 })
    const unlockedAt = Date.now()

    await openLibrary(page, library)
    await expect(page.getByText('First Note').first()).toBeVisible({ timeout: 60_000 })
    await addNote(page, '# Encrypted At Rest\n\nwritten with encrypted storage on')
    await expectUploaded(user.id, entries)
    expect(uploadsSince(seen, unlockedAt).every((r) => r.sub === user.id && r.status === 200)).toBe(true)
  })

  test('signing out and in again with encrypted storage reopens the same database', async ({ newDevice }) => {
    const page = await newDevice()
    const { user, library, entries } = await userWithLibrary(page)
    await goHome(page)
    await enableEncryptedStorage(page)
    await unlock(page, user.password)
    await expect(page.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    await logout(page)
    await submitLogin(page, user)
    await expect(page.getByText(library).first()).toBeVisible({ timeout: 60_000 })
    await openLibrary(page, library)
    await addNote(page, '# Second Encrypted Session\n\nwritten after signing back in')
    await expectUploaded(user.id, entries)
  })

  test('a second tab asks for the password and then shares the unlocked database', async ({ newDevice }) => {
    const tab1 = await newDevice()
    const { user, library, entries } = await userWithLibrary(tab1)
    await goHome(tab1)
    await enableEncryptedStorage(tab1)
    await unlock(tab1, user.password)
    await expect(tab1.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    const tab2 = await newTab(tab1)
    await expect(tab2.getByRole('button', { name: 'Unlock' })).toBeVisible({ timeout: 60_000 })
    await unlock(tab2, user.password)
    await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })
    await openLibrary(tab2, library)
    await addNote(tab2, '# Encrypted Tab Two\n\nwritten in the second tab')
    await expectUploaded(user.id, entries)

    // The first tab is still signed in and working.
    await expect(tab1.getByRole('button', { name: 'Account menu' })).toBeVisible()
    await openLibrary(tab1, library)
    await expect(tab1.getByText('Encrypted Tab Two').first()).toBeVisible({ timeout: 30_000 })
  })
})

test.describe('clearing the account', () => {
  async function clear(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Account menu' }).click()
    await page.getByRole('button', { name: 'Clear', exact: true }).click()
    await expect(page.locator('input[type=email]')).toBeVisible({ timeout: 60_000 })
  }

  test('"Clear" signs out and deletes the local database; signing in again restores it from the server', async ({ newDevice }) => {
    const page = await newDevice()
    const { user, library } = await userWithLibrary(page)
    await goHome(page)
    await clear(page)

    expect(await storedSession(page)).toBeNull()
    await expect.poll(async () => (await databaseNames(page)).filter((n) => n.includes(user.id))).toEqual([])

    await submitLogin(page, user)
    await expect(page.getByText(library).first()).toBeVisible({ timeout: 60_000 })
    await openLibrary(page, library)
    await expect(page.getByText('First Note').first()).toBeVisible({ timeout: 60_000 })
  })

  test('"Clear" with another tab open deletes the database and signs that tab out too', async ({ newDevice }) => {
    const tab1 = await newDevice()
    const { user, library } = await userWithLibrary(tab1)
    const tab2 = await newTab(tab1)
    await expect(tab2.getByText(library).first()).toBeVisible({ timeout: 60_000 })

    await goHome(tab1)
    await clear(tab1)
    await expect(tab2.locator('input[type=email]')).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(async () => (await databaseNames(tab1)).filter((n) => n.includes(user.id)), { timeout: 20_000 })
      .toEqual([])

    await submitLogin(tab1, user)
    await expect(tab1.getByText(library).first()).toBeVisible({ timeout: 60_000 })
    await openLibrary(tab1, library)
    await expect(tab1.getByText('First Note').first()).toBeVisible({ timeout: 60_000 })
  })
})
