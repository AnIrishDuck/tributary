// Regressions found in the first worker-mode build and since fixed. Each test
// failed then; they stay as guards.
import { test, expect, createUser, onboard, login, createLibrary, addNote, signOut, countStreamRequests, navigate, stack } from './helpers'

// The home page and the worker's sync companion both run localMigrations() on
// the home library; migrate() used to check and insert in separate steps, and
// the loser logged "Failed to fetch home data: duplicate key ...".
test('signing in on a second device logs no errors', async ({ newDevice }) => {
  const user = await createUser()
  await onboard(await newDevice('device A'), user)

  const b = await newDevice('device B')
  await login(b, user)
  await expect(b.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()
  await b.waitForTimeout(2_000)
  // The newDevice fixture fails the test on the console error.
})

// SyncScheduler used to sync only the focused library while one is
// focused, while counting streams it has not visited yet as "behind". A host
// that starts with a library already focused (the page was loaded on a
// library or note URL) therefore never visited the home library, never
// considered itself caught up, and polled every 10ms (activeDelay) instead of
// every 15s (idleDelay): about 30 requests per second, for as long as the tab
// stays inside the library. The home library was not synced at all during that time
// (next test).
test('a note opened directly by URL does not make the worker poll the server in a tight loop', async ({ newDevice }) => {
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

test('a tab loaded directly on a library still receives a library created elsewhere', async ({ newDevice, allowProblem }) => {
  // The last step is done offline, to prove the data arrived beforehand.
  allowProblem(/./)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Focused')
  await addNote(a, '# Here\n\nStaying on this note.')
  await a.reload()
  await expect(a.getByText('Staying on this note.')).toBeVisible({ timeout: 60_000 })

  const b = await newDevice('device B')
  await login(b, user)
  await createLibrary(b, 'Made Elsewhere')

  // A never leaves the note while the home library changes on the server.
  await a.waitForTimeout(40_000)
  await a.context().setOffline(true)
  await navigate(a, `${stack().appUrl}#/`)
  await expect(a.getByRole('heading', { name: 'Made Elsewhere', level: 4 })).toBeVisible({ timeout: 15_000 })
})

// Signing out closes the worker connection, and the auth listener then tried
// to hand the (now empty) token to it:
// "Failed to pass auth token to worker: Error: Tributary worker connection is closed".
test('signing out logs no errors', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)

  await signOut(page)
  await page.waitForTimeout(1_000)
})
