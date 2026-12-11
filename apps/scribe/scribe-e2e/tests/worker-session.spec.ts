// Worker mode: the worker is started at sign-in and stopped at sign-out, and
// each account has its own database. These tests cover that lifecycle.
import { randomUUID } from 'node:crypto'
import { test, expect, createUser, onboard, login, createLibrary, addNote, editNote, signOut, goHome, openLibrary, libraryUrlOf, stack, MIGRATION_RACE, AUTH_PUSH_AFTER_CLOSE } from './helpers'

test('data is still there after signing out and in again on the same device', async ({ newDevice, allowProblem }) => {
  allowProblem(AUTH_PUSH_AFTER_CLOSE)
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Kept')
  await addNote(page, '# Kept Note\n\nStill here after signing in again.')

  await goHome(page)
  await signOut(page)
  await login(page, user)

  await openLibrary(page, 'Kept')
  await page.getByRole('heading', { name: 'Kept Note', level: 3 }).click()
  await expect(page.getByText('Still here after signing in again.')).toBeVisible()
  // The worker was restarted by the new sign-in; writing must work again.
  await editNote(page, 'Still here after signing in again.', '# Kept Note\n\nEdited in the second session.')
  await expect(page.getByText('Edited in the second session.')).toBeVisible()
})

test('signing out and in three times in a row keeps working', async ({ newDevice, allowProblem }) => {
  allowProblem(AUTH_PUSH_AFTER_CLOSE)
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Cycles')
  for (let i = 1; i <= 3; i++) {
    await goHome(page)
    await signOut(page)
    await login(page, user)
    await openLibrary(page, 'Cycles')
    await addNote(page, `# Round ${i}\n\nWritten in session ${i}.`)
  }
  await page.goto(libraryUrlOf(page))
  for (let i = 1; i <= 3; i++) {
    await expect(page.getByRole('heading', { name: `Round ${i}`, level: 3 })).toBeVisible({ timeout: 60_000 })
  }
})

test('a second account on the same device sees none of the first account\'s data', async ({ newDevice, allowProblem }) => {
  allowProblem(AUTH_PUSH_AFTER_CLOSE)
  allowProblem(MIGRATION_RACE)
  // Bob opening the URL of a library he has no key for.
  allowProblem(/Error loading content: Error: Failed to get library/)
  const alice = await createUser()
  const bob = await createUser()
  const bobSetup = await newDevice('bob setup')
  await onboard(bobSetup, bob)

  const page = await newDevice('shared device')
  await onboard(page, alice)
  const secret = `alice-${randomUUID()}`
  await createLibrary(page, 'Alice Only')
  await addNote(page, `# Alice Note\n\n${secret}`)
  const aliceNoteUrl = page.url()

  await goHome(page)
  await signOut(page)
  await login(page, bob)
  await expect(page.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()
  await expect(page.getByText('Alice Only')).toHaveCount(0)

  // Even with the exact URL of Alice's note, Bob's worker has nothing to show.
  await page.goto(aliceNoteUrl)
  await page.waitForTimeout(5_000)
  await expect(page.getByText(secret)).toHaveCount(0)
})

test('"Clear" wipes the local database; signing in again restores everything from the server', async ({ newDevice, allowProblem }) => {
  allowProblem(AUTH_PUSH_AFTER_CLOSE)
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Restored')
  await addNote(page, '# Restored Note\n\nBack from the server.')
  await goHome(page)
  const databases = () => page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name))
  expect((await databases()).some((n) => n?.includes(user.id))).toBe(true)

  await page.getByRole('button', { name: 'Account menu' }).click()
  await page.getByRole('button', { name: 'Clear' }).click()
  await expect(page.locator('input[type=email]')).toBeVisible({ timeout: 60_000 })
  await expect(async () => {
    expect((await databases()).some((n) => n?.includes(user.id)), 'local database still present after Clear').toBe(false)
  }).toPass({ timeout: 30_000 })
  await expect(page.locator('input[type=email]')).toBeVisible({ timeout: 60_000 })

  await login(page, user)
  await openLibrary(page, 'Restored')
  await page.getByRole('heading', { name: 'Restored Note', level: 3 }).click()
  await expect(page.getByText('Back from the server.')).toBeVisible()
})

test('data written just before closing the only tab is there when the app is opened again', async ({ newDevice, allowProblem }) => {
  // The server is deliberately unreachable in the second half.
  allowProblem(/fetch/i)
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Durable')
  await addNote(page, '# Last Words\n\nWritten right before closing.')
  const noteUrl = page.url()
  const context = page.context()
  await page.close()

  // Same device, later: block the server so only the local database can answer.
  const reopened = await context.newPage()
  await context.route(`${stack().apiUrl}/functions/**`, (route) => route.abort())
  await reopened.goto(noteUrl)
  await expect(reopened.getByText('Written right before closing.')).toBeVisible({ timeout: 60_000 })
})
