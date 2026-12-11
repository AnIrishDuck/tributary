// Worker mode: several tabs of one device share a single database, owned by
// the leader tab's worker. These tests cover what that makes possible and
// what happens when the leader goes away.
import { test, expect, createUser, onboard, login, createLibrary, addNote, editNote, openTab, openLibrary, serverBlobCount, navigate, libraryUrlOf, signOut, MIGRATION_RACE, AUTH_PUSH_AFTER_CLOSE } from './helpers'

test('a second tab on the same device shows the first tab\'s data', async ({ newDevice }) => {
  const user = await createUser()
  const tab1 = await newDevice()
  await onboard(tab1, user)
  await createLibrary(tab1, 'Shared Tabs')
  await addNote(tab1, '# Tab One Note\n\nWritten in tab one.')

  const tab2 = await openTab(tab1)
  await expect(tab2.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
  await openLibrary(tab2, 'Shared Tabs')
  await tab2.getByText('Tab One Note').first().click()
  await expect(tab2.getByText('Written in tab one.')).toBeVisible()
})

test('a note written in a follower tab is visible in the leader tab without a reload', async ({ newDevice }) => {
  const user = await createUser()
  const leader = await newDevice()
  await onboard(leader, user)
  await createLibrary(leader, 'Shared Tabs')
  const libraryUrl = leader.url()

  const follower = await openTab(leader, libraryUrl)
  await expect(follower.getByRole('button', { name: 'Edit collection' })).toHaveText('Shared Tabs', { timeout: 60_000 })
  await addNote(follower, '# Follower Note\n\nWritten in the follower tab.')

  // The leader is still on the library's note list; navigate within the app
  // (no reload) and the note must be there, straight from the shared database.
  await navigate(leader, noteListUrl(libraryUrl))
  await navigate(leader, libraryUrl)
  await expect(leader.getByText('Follower Note').first()).toBeVisible()
  await leader.getByText('Follower Note').first().click()
  await expect(leader.getByText('Written in the follower tab.')).toBeVisible()
})

test('an edit in one tab shows in another tab of the same device', async ({ newDevice }) => {
  const user = await createUser()
  const tab1 = await newDevice()
  await onboard(tab1, user)
  await createLibrary(tab1, 'Shared Tabs')
  await addNote(tab1, '# Shared Note\n\nFirst version.')
  const noteUrl = tab1.url()

  const tab2 = await openTab(tab1, noteUrl)
  await expect(tab2.getByText('First version.')).toBeVisible({ timeout: 60_000 })
  await editNote(tab2, 'First version.', '# Shared Note\n\nSecond version.')
  await expect(tab2.getByText('Second version.')).toBeVisible()

  // Re-open the note in tab 1 by in-app navigation.
  await navigate(tab1, libraryUrlOf(tab1))
  await tab1.getByRole('heading', { name: 'Shared Note', level: 3 }).click()
  await expect(tab1.getByText('Second version.')).toBeVisible()
  await expect(tab1.getByText(/version: \w+ \(2\/2\)/)).toBeVisible()
})

test('when the leader tab closes, a follower takes over: reads, writes and uploads keep working', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const leader = await newDevice('device A')
  await onboard(leader, user)
  await createLibrary(leader, 'Failover')
  await addNote(leader, '# Before Failover\n\nWritten while tab one led.')
  const libraryUrl = libraryUrlOf(leader)

  const follower = await openTab(leader, libraryUrl)
  await expect(follower.getByText('Before Failover').first()).toBeVisible({ timeout: 60_000 })

  await leader.close()

  // Reads still work...
  await follower.getByText('Before Failover').first().click()
  await expect(follower.getByText('Written while tab one led.')).toBeVisible({ timeout: 60_000 })
  // ...and so do writes,
  await navigate(follower, libraryUrl)
  const before = await serverBlobCount(user.id)
  await addNote(follower, '# After Failover\n\nWritten after the leader closed.')
  await expect(follower.getByText('Written after the leader closed.')).toBeVisible()
  // ...which reach the server,
  await expect(async () => expect(await serverBlobCount(user.id)).toBeGreaterThan(before)).toPass({ timeout: 30_000 })

  // ...and therefore another device.
  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Failover')
  await expect(b.getByText('Before Failover').first()).toBeVisible()
  await b.getByText('After Failover').first().click()
  await expect(b.getByText('Written after the leader closed.')).toBeVisible()
})

test('a third tab opened after a failover joins the new leader', async ({ newDevice }) => {
  const user = await createUser()
  const tab1 = await newDevice()
  await onboard(tab1, user)
  await createLibrary(tab1, 'Failover')
  await addNote(tab1, '# Survivor\n\nStill here.')
  const noteUrl = tab1.url()

  const tab2 = await openTab(tab1, noteUrl)
  await expect(tab2.getByText('Still here.')).toBeVisible({ timeout: 60_000 })
  await tab1.close()

  const tab3 = await openTab(tab2, noteUrl)
  await expect(tab3.getByText('Still here.')).toBeVisible({ timeout: 60_000 })
  await editNote(tab3, 'Still here.', '# Survivor\n\nEdited in tab three.')
  await expect(tab3.getByText('Edited in tab three.')).toBeVisible()

  await tab2.reload()
  await expect(tab2.getByText('Edited in tab three.')).toBeVisible({ timeout: 60_000 })
})

test('closing a follower tab leaves the leader working', async ({ newDevice }) => {
  const user = await createUser()
  const leader = await newDevice()
  await onboard(leader, user)
  await createLibrary(leader, 'Followers')
  const follower = await openTab(leader)
  await expect(follower.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })
  await follower.close()

  await addNote(leader, '# Leader Note\n\nThe leader carries on.')
  await expect(leader.getByText('The leader carries on.')).toBeVisible()
})

test('reloading the leader tab hands the database to the other tab and back without losing data', async ({ newDevice }) => {
  const user = await createUser()
  const tab1 = await newDevice()
  await onboard(tab1, user)
  await createLibrary(tab1, 'Reloads')
  await addNote(tab1, '# Durable\n\nSurvives reloads.')
  const noteUrl = tab1.url()
  const tab2 = await openTab(tab1, noteUrl)
  await expect(tab2.getByText('Survives reloads.')).toBeVisible({ timeout: 60_000 })

  for (const tab of [tab1, tab2, tab1]) {
    await tab.reload()
    await expect(tab.getByText('Survives reloads.')).toBeVisible({ timeout: 60_000 })
  }
  await editNote(tab2, 'Survives reloads.', '# Durable\n\nEdited after three reloads.')
  await tab1.reload()
  await expect(tab1.getByText('Edited after three reloads.')).toBeVisible({ timeout: 60_000 })
})

test('signing out in one tab does not leave another tab showing a broken page', async ({ newDevice, allowProblem }) => {
  allowProblem(AUTH_PUSH_AFTER_CLOSE)
  const user = await createUser()
  const tab1 = await newDevice()
  await onboard(tab1, user)
  const tab2 = await openTab(tab1)
  await expect(tab2.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 60_000 })

  await signOut(tab1)

  // The session is shared (localStorage), so the other tab ends up signed out too.
  await expect(tab2.locator('input[type=email]')).toBeVisible({ timeout: 60_000 })
  // And signing in again there works.
  await login(tab2, user)
  await expect(tab2.getByRole('heading', { name: 'No libraries yet' })).toBeVisible()
})

test('the leader closing while a follower has unsaved text in the editor does not lose the save', async ({ newDevice }) => {
  const user = await createUser()
  const leader = await newDevice()
  await onboard(leader, user)
  await createLibrary(leader, 'Mid Flight')
  const libraryUrl = libraryUrlOf(leader)
  const follower = await openTab(leader, libraryUrl)
  await expect(follower.getByRole('button', { name: 'Edit collection' })).toHaveText('Mid Flight', { timeout: 60_000 })

  // Start a note in the follower, then lose the leader before saving.
  await follower.getByRole('button', { name: 'Open menu' }).click()
  await follower.getByRole('link', { name: 'Add Note' }).click()
  await follower.locator('.cm-content').click()
  await follower.keyboard.press('ControlOrMeta+A')
  await follower.keyboard.type('# Mid Flight Note\n\nTyped before the leader closed.')
  await leader.close()
  await follower.getByRole('button', { name: 'Add Note' }).click()

  await expect(follower).not.toHaveURL(/\+note$/, { timeout: 60_000 })
  await expect(follower.getByText('Typed before the leader closed.')).toBeVisible()
  await follower.reload()
  await expect(follower.getByText('Typed before the leader closed.')).toBeVisible({ timeout: 60_000 })
})

test('five tabs closed one after another, oldest first, leave the last one working', async ({ newDevice }) => {
  const user = await createUser()
  const first = await newDevice()
  await onboard(first, user)
  await createLibrary(first, 'Succession')
  await addNote(first, '# Heirloom\n\nPassed down.')
  const noteUrl = first.url()
  const tabs = [first]
  for (let i = 0; i < 4; i++) {
    const tab = await openTab(first, noteUrl)
    await expect(tab.getByText('Passed down.')).toBeVisible({ timeout: 60_000 })
    tabs.push(tab)
  }

  // Tabs take over in an order the test does not control; closing them oldest
  // first makes sure the leader is closed at least once along the way.
  for (const tab of tabs.slice(0, 4)) await tab.close()

  const last = tabs[4]
  await editNote(last, 'Passed down.', '# Heirloom\n\nEdited by the last tab standing.')
  await expect(last.getByText('Edited by the last tab standing.')).toBeVisible()
  await expect(last.getByText(/version: \w+ \(2\/2\)/)).toBeVisible()
})

/** The +note route of a library: somewhere else inside the app to navigate away to. */
function noteListUrl(libraryUrl: string): string {
  return `${libraryUrl}+note`
}
