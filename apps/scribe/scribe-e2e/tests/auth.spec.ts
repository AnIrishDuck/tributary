import { test, expect, createUser, onboard, login, stack, MIGRATION_RACE } from './helpers'

test('a new user sets a password from their recovery link and lands on an empty home', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()

  await onboard(page, user)

  await expect(page.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()
  await expect(page.getByRole('button', { name: /create new library/i }).first()).toBeVisible()
})

test('the same user can sign in again with the password they chose', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  await onboard(await newDevice(), user)

  const page = await newDevice()
  await login(page, user)

  await expect(page.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()
})

test('a wrong password is rejected', async ({ newDevice, allowProblem }) => {
  // Auth answers a bad password with 400; that is the behaviour under test.
  allowProblem(/HTTP 400 POST .*\/auth\/v1\/token/)
  const user = await createUser()
  await onboard(await newDevice(), user)

  const page = await newDevice()
  await page.goto(stack().appUrl)
  await page.locator('input[type=email]').fill(user.email)
  await page.locator('input[type=password]').fill('not the password')
  const rejected = page.waitForResponse((r) => r.url().includes('/auth/v1/token') && r.status() === 400)
  await page.locator('button[type=submit]').click()
  await rejected

  await expect(page.getByText('Invalid login credentials')).toBeVisible()
  await expect(page.locator('input[type=email]')).toBeVisible()
})
