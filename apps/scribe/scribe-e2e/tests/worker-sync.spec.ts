// Worker mode: background sync runs in the leader's worker. These tests cover
// what the user sees of it, and how hard it hits the server.
import { test, expect, createUser, onboard, login, createLibrary, addNote, editNote, openLibrary, countStreamRequests, navigate, libraryUrlOf, MIGRATION_RACE } from './helpers'

// Once everything is synced the host should poll every 15s (idleDelay). Allow
// generous slack; a tight loop makes hundreds of requests in this window.
const IDLE_WINDOW_MS = 10_000
const IDLE_MAX_REQUESTS = 12

test('an idle home page does not hammer the server', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await page.waitForTimeout(3_000)

  expect(await countStreamRequests(page, IDLE_WINDOW_MS)).toBeLessThanOrEqual(IDLE_MAX_REQUESTS)
})

test('an idle open library does not hammer the server', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Quiet')
  await addNote(page, '# Quiet Note\n\nNothing happening.')
  await page.waitForTimeout(3_000)

  expect(await countStreamRequests(page, IDLE_WINDOW_MS)).toBeLessThanOrEqual(IDLE_MAX_REQUESTS)
})

test('an idle second device, signed in and inside a library, does not hammer the server', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Quiet')
  await addNote(a, '# Quiet Note\n\nNothing happening.')

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Quiet')
  await expect(b.getByText('Quiet Note').first()).toBeVisible()
  await b.waitForTimeout(3_000)

  expect(await countStreamRequests(b, IDLE_WINDOW_MS)).toBeLessThanOrEqual(IDLE_MAX_REQUESTS)
})

test('a hidden tab slows background sync right down', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await page.waitForTimeout(3_000)

  // Chromium headless never really hides a page; report it hidden the way the
  // app reads it (document.hidden + visibilitychange).
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForTimeout(1_000)

  // hiddenDelay is 30s: at most the pass that was already scheduled.
  expect(await countStreamRequests(page, 12_000)).toBeLessThanOrEqual(2)
})

test('a tab that becomes visible again catches up straight away instead of waiting out the hidden delay', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  const b = await newDevice('device B')
  await login(b, user)
  await expect(b.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()
  await b.waitForTimeout(2_000)

  const setHidden = (hidden: boolean) => b.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
  await setHidden(true)
  await b.waitForTimeout(1_000)
  await createLibrary(a, 'While You Were Away')
  await b.waitForTimeout(3_000)

  await setHidden(false)

  // hiddenDelay is 30s and idleDelay 15s; waking up must beat both.
  await expect(b.getByRole('heading', { name: 'While You Were Away', level: 4 })).toBeVisible({ timeout: 10_000 })
})

test('a library created on one device appears on another that is already open, without a reload', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  const b = await newDevice('device B')
  await login(b, user)
  await expect(b.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()

  await createLibrary(a, 'Made On A')

  await expect(b.getByRole('heading', { name: 'Made On A', level: 4 })).toBeVisible({ timeout: 90_000 })
})

test('a note added on one device appears in the open note list of another, without a reload', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Live')
  await addNote(a, '# First\n\nOne.')

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Live')
  await expect(b.getByText('First').first()).toBeVisible()

  await navigate(a, libraryUrlOf(a))
  await addNote(a, '# Second Arrival\n\nTwo.')

  await expect(b.getByText('Second Arrival').first()).toBeVisible({ timeout: 90_000 })
})

test('an edit made on one device shows on another that has the note open, without a reload', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Live')
  await addNote(a, '# Live Note\n\nBefore.')

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Live')
  await b.getByText('Live Note').first().click()
  await expect(b.getByText('Before.')).toBeVisible()

  await a.reload()
  await expect(a.getByText('Before.')).toBeVisible({ timeout: 60_000 })
  await editNote(a, 'Before.', '# Live Note\n\nAfter.')

  await expect(b.getByText('After.')).toBeVisible({ timeout: 90_000 })
})

test('several notes and edits (more than one sync batch) all reach a second device', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  test.setTimeout(240_000)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Batches')
  const libraryUrl = a.url()
  const titles = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot']
  for (const title of titles) {
    await a.goto(libraryUrl)
    await addNote(a, `# ${title}\n\nBody of ${title}.`)
  }

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Batches')
  for (const title of titles) {
    await expect(b.getByRole('heading', { name: title, level: 3 })).toBeVisible({ timeout: 60_000 })
  }
  await b.getByRole('heading', { name: 'Foxtrot', level: 3 }).click()
  await expect(b.getByText('Body of Foxtrot.')).toBeVisible()
})
