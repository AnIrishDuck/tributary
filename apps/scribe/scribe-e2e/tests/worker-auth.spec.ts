// Worker mode: the worker has its own server connection but no access to the
// Supabase session. When the server rejects its token it asks the tabs to
// refresh, and the tab hands the new token back.
import { test, expect, createUser, onboard, createLibrary, addNote, openTab, serverBlobCount, navigate, libraryUrlOf, stack } from './helpers'
import type { BrowserContext } from '@playwright/test'

/** Answers the next `count` writes to the stream function with 401, as an expired token would get. */
async function rejectNextWrites(context: BrowserContext, count: number): Promise<{ rejected: () => number }> {
  let rejected = 0
  await context.route(`${stack().apiUrl}/functions/v1/stream/**`, async (route) => {
    if (route.request().method() !== 'GET' && rejected < count) {
      rejected++
      await route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Unauthorized"}' })
    } else {
      await route.continue()
    }
  })
  return { rejected: () => rejected }
}

test('when the server rejects the worker\'s token, the tab refreshes it and the write goes through', async ({ newDevice, allowProblem }) => {
  // The injected 401 itself.
  allowProblem(/HTTP 401 .*\/functions\/v1\/stream\//)
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Tokens')
  const before = await serverBlobCount(user.id)

  const refreshed = page.waitForRequest((r) => r.url().includes('/auth/v1/token') && r.url().includes('refresh_token'), { timeout: 60_000 })
  const writes = await rejectNextWrites(page.context(), 1)
  await addNote(page, '# Refreshed\n\nSaved after a token refresh.')

  await refreshed
  expect(writes.rejected()).toBe(1)
  await expect(page.getByText('Saved after a token refresh.')).toBeVisible()
  await expect(async () => expect(await serverBlobCount(user.id)).toBeGreaterThan(before)).toPass({ timeout: 30_000 })
})

test('a token refresh also works when the write comes from a follower tab', async ({ newDevice, allowProblem }) => {
  allowProblem(/HTTP 401 .*\/functions\/v1\/stream\//)
  const user = await createUser()
  const leader = await newDevice()
  await onboard(leader, user)
  await createLibrary(leader, 'Tokens')
  const follower = await openTab(leader, libraryUrlOf(leader))
  await expect(follower.getByRole('button', { name: 'Edit collection' })).toHaveText('Tokens', { timeout: 60_000 })
  const before = await serverBlobCount(user.id)

  const writes = await rejectNextWrites(leader.context(), 1)
  await addNote(follower, '# From The Follower\n\nSaved after a token refresh.')

  expect(writes.rejected()).toBe(1)
  await expect(follower.getByText('Saved after a token refresh.')).toBeVisible()
  await expect(async () => expect(await serverBlobCount(user.id)).toBeGreaterThan(before)).toPass({ timeout: 30_000 })
  // And the leader sees it too.
  await navigate(leader, `${libraryUrlOf(leader)}+note`)
  await navigate(leader, libraryUrlOf(leader))
  await expect(leader.getByRole('heading', { name: 'From The Follower', level: 3 })).toBeVisible()
})
