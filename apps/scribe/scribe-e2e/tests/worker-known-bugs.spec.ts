// Bugs found in worker mode, each pinned by a test marked test.fail().
// When one is fixed Playwright reports "expected to fail, but passed":
// remove the test.fail() line (and, for the migration race, the
// allowProblem(MIGRATION_RACE) calls in the other specs).
import { test, expect, createUser, onboard, login, createLibrary, addNote, signOut, countStreamRequests } from './helpers'

// KNOWN BUG. See MIGRATION_RACE in helpers.ts.
test('signing in on a second device logs no errors', async ({ newDevice }) => {
  test.fail()
  const user = await createUser()
  await onboard(await newDevice('device A'), user)

  const b = await newDevice('device B')
  await login(b, user)
  await expect(b.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()
  await b.waitForTimeout(2_000)
  // The newDevice fixture fails the test on the console error.
})

// KNOWN BUG. SyncScheduler only ever syncs the focused library while one is
// focused, but it counts streams it has not visited yet as "behind". A host
// that starts with a library already focused (the page was loaded on a
// library or note URL) therefore never visits the home library, never
// considers itself caught up, and polls every 10ms (activeDelay) instead of
// every 15s (idleDelay): about 30 requests per second, for as long as the tab
// stays inside the library. It also means the home library is not synced at
// all during that time.
test('a note opened directly by URL does not make the worker poll the server in a tight loop', async ({ newDevice }) => {
  test.fail()
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Quiet')
  await addNote(page, '# Quiet Note\n\nNothing happening.')
  await page.reload()
  await expect(page.getByText('Nothing happening.')).toBeVisible({ timeout: 60_000 })
  await page.waitForTimeout(3_000)

  expect(await countStreamRequests(page, 10_000)).toBeLessThanOrEqual(12)
})

// KNOWN BUG. Signing out closes the worker connection, and the auth listener
// then tries to hand the (now empty) token to it:
// "Failed to pass auth token to worker: Error: Tributary worker connection is closed".
test('signing out logs no errors', async ({ newDevice }) => {
  test.fail()
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)

  await signOut(page)
  await page.waitForTimeout(1_000)
})
