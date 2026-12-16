// Several tabs of one browser on the same account.
//
// With the Tributary worker, the tabs share one local database: each tab's
// worker joins an election, the leader opens the database and runs background
// sync, and the others relay to it. These tests check that the user never
// notices which tab that is, and that leadership moves cleanly when tabs
// close, reload or sign out.
import { test, expect, createUser, onboard, login } from './helpers'
import {
  seed, openTab, expectElection, expectNotes, expectNotesOnServer, writeNote, nodeId, topology, signOut, signInHere,
  clearAccount, expectAppReady, expectLoginScreen, localDatabases, LIBRARY, HAND_OVER_NOISE, SIGN_OUT_NOISE,
} from './tabs'

test('tabs share one database behind a single leader', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first

  // The only tab leads.
  expect((await expectElection([a])).leader).toBe(a)

  // A second and third tab join as followers; the first tab keeps the lead.
  const b = await openTab(a)
  const c = await openTab(a)
  expect((await expectElection([a, b, c])).leader).toBe(a)

  // What one tab writes, every tab reads, whichever side of the leader it is on.
  await expectNotes(b, seeded)
  await writeNote(b, seeded, 'From A Follower')
  await writeNote(a, seeded, 'From The Leader')
  for (const tab of [a, b, c]) await expectNotes(tab, seeded)

  await expectNotesOnServer(newDevice, seeded)
})

test('a follower shows a note the moment another tab has saved it', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a, seeded.libraryUrl)
  await expect(b.getByText('Seed Note').first()).toBeVisible()

  const note = await writeNote(a, seeded, 'Written Elsewhere')

  // No reload: the listing is re-read from the shared database on navigation.
  await b.goto(note.url)
  await expect(b.getByText(note.body)).toBeVisible()
})

test('closing the leader tab hands the database to another tab', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  const c = await openTab(a)
  const before = await expectElection([a, b, c])
  expect(before.leader).toBe(a)

  await a.close()

  const after = await expectElection([b, c])
  expect(after.topology.leader).not.toBe(before.topology.leader)
  // Nothing the old leader had saved is lost, and both sides of the new
  // leader can write.
  await expectNotes(after.leader, seeded)
  await expectNotes(after.followers[0], seeded)
  await writeNote(after.leader, seeded, 'From The New Leader')
  await writeNote(after.followers[0], seeded, 'From Its Follower')
  for (const tab of [b, c]) await expectNotes(tab, seeded)

  // The new leader has a working server connection (it was handed a token).
  await expectNotesOnServer(newDevice, seeded)
})

test('closing a follower tab does not disturb the leader', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  const before = await expectElection([a, b])

  await b.close()

  const after = await expectElection([a])
  expect(after.topology.leader).toBe(before.topology.leader)
  await writeNote(a, seeded, 'After The Follower Left')

  // A tab opened later still finds the same leader.
  const c = await openTab(a)
  expect((await expectElection([a, c])).topology.leader).toBe(before.topology.leader)
  await expectNotes(c, seeded)
})

test('reloading the leader demotes it and it rejoins as a follower', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  const before = await expectElection([a, b])
  expect(before.leader).toBe(a)
  const oldNode = await nodeId(a)

  await a.reload()
  await expectAppReady(a)

  const after = await expectElection([a, b])
  expect(after.leader).toBe(b)
  expect(await nodeId(a)).not.toBe(oldNode)

  await expectNotes(a, seeded)
  await writeNote(a, seeded, 'From The Demoted Tab')
  await writeNote(b, seeded, 'From The Promoted Tab')
  for (const tab of [a, b]) await expectNotes(tab, seeded)
  await expectNotesOnServer(newDevice, seeded)
})

test('reloading a follower leaves the leader in place', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  const before = await expectElection([a, b])

  await b.reload()
  await expectAppReady(b)

  const after = await expectElection([a, b])
  expect(after.topology.leader).toBe(before.topology.leader)
  await writeNote(b, seeded, 'After Reloading')
  await expectNotes(a, seeded)
})

test('leadership survives a chain of hand-overs', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  test.slow()
  const seeded = await seed(newDevice)
  let tabs = [seeded.first, await openTab(seeded.first), await openTab(seeded.first), await openTab(seeded.first)]
  const leaders = new Set<string>()

  // Close the leader over and over, writing through a survivor each time.
  while (tabs.length > 1) {
    const { leader, followers, topology: seen } = await expectElection(tabs)
    leaders.add(seen.leader!)
    await leader.close()
    tabs = followers
    await writeNote(tabs[tabs.length - 1], seeded, `After Hand Over ${4 - tabs.length}`)
  }
  const last = await expectElection(tabs)
  leaders.add(last.topology.leader!)
  expect(leaders.size, 'each hand-over elected a different node').toBe(4)

  // The last tab standing has everything, and so does the server.
  await expectNotes(tabs[0], seeded)
  await expectNotesOnServer(newDevice, seeded)

  // And the election still works for tabs opened afterwards.
  const late = await openTab(tabs[0])
  expect((await expectElection([tabs[0], late])).leader).toBe(tabs[0])
  await expectNotes(late, seeded)
})

test('a new leader carries on background sync for the tabs that remain', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  const c = await openTab(a)
  expect((await expectElection([a, b, c])).leader).toBe(a)

  await a.close()
  const { leader, followers } = await expectElection([b, c])
  const follower = followers[0]

  // Another device writes a note. It can only reach this browser through the
  // new leader's background sync, since the follower never talks to the
  // server itself. Reloading the follower does not change who leads.
  const other = await newDevice('other device')
  await login(other, seeded.user)
  await other.getByText(LIBRARY).first().click()
  await expect(other.getByText('Seed Note').first()).toBeVisible({ timeout: 60_000 })
  const remote = await writeNote(other, seeded, 'From Another Device')

  await follower.goto(remote.url)
  await expect(async () => {
    await follower.reload()
    await expect(follower.getByText(remote.body)).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 60_000 })
  expect((await expectElection([b, c])).leader).toBe(leader)
})

test('all tabs closed and reopened at once: one leader, nothing lost', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first
  const context = a.context()
  const b = await openTab(a)
  await writeNote(b, seeded, 'Before The Restart')
  await expectElection([a, b])

  // The browser keeps its storage, but no tab and no worker is left.
  await Promise.all([a.close(), b.close()])

  // Like a browser restoring its tabs: they all start at the same time.
  const reopened = await Promise.all([1, 2, 3].map(() => openTab(context, seeded.libraryUrl)))
  await expectElection(reopened)
  for (const tab of reopened) await expectNotes(tab, seeded)
  await writeNote(reopened[2], seeded, 'After The Restart')
  await expectNotes(reopened[0], seeded)
})

// A write in flight when the leader goes away is rejected with
// LeaderChangedError rather than repeated, because nobody knows whether the
// old leader applied it. In the editor that is "Failed to save note: ...
// indeterminate state", with the text still there.
//
// KNOWN BUG, not asserted because it depends on timing: the old leader often
// HAS applied the write, so saving again makes a second note with the same
// slug ("Multiple notes match"). That happened in most interrupted saves seen
// while writing this test. Looking at the library before saving again does
// not help: the first note can be missing from the new leader's database and
// only come back from the server a moment later. So this test checks what
// does hold: the failure is visible, the text is kept, and the note is there
// afterwards, at least once.
test('a save interrupted by a hand-over fails visibly and the note is not lost', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  // What the editor logs when its save is rejected. Usually the rejection
  // itself; sometimes the insert went through and reading it back did not,
  // or the new leader is still behind the server and refuses writes.
  allowProblem(/Error saving note: (LeaderChangedError|SyncRequiredError|Error: Failed to retrieve inserted note)/)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a, seeded.libraryUrl)
  expect((await expectElection([a, b])).leader).toBe(a)

  await b.getByRole('button', { name: 'Open menu' }).click()
  await b.getByRole('link', { name: 'Add Note' }).click()
  await b.locator('.cm-content').click()
  await b.keyboard.press('ControlOrMeta+A')
  await b.keyboard.type('# Racing Note\n\nSaved while the leader was closing.')
  const save = b.getByRole('button', { name: 'Add Note' })
  const failed = b.getByText(/Failed to save note/)

  // The follower saves while the leader's tab is closing.
  await save.click()
  await b.waitForTimeout(60)
  await a.close()

  // Either the save went through (the editor is left for the note), or it
  // failed where the user can see it and the editor still has the text.
  await expect(async () => {
    expect(!/\+note$/.test(b.url()) || (await failed.isVisible())).toBe(true)
  }).toPass({ timeout: 30_000 })
  if (/\+note$/.test(b.url())) {
    await expect(b.locator('.cm-content')).toContainText('Saved while the leader was closing.')
    // Saving again works once the new leader has caught up.
    await expect(async () => {
      await save.click()
      await expect(b).not.toHaveURL(/\+note$/, { timeout: 5_000 })
    }).toPass({ timeout: 60_000 })
  }

  expect((await expectElection([b])).leader).toBe(b)
  await b.goto(seeded.libraryUrl)
  await expect(b.getByRole('heading', { name: 'Seed Note' })).toBeVisible()
  await expect(b.getByRole('heading', { name: 'Racing Note' }).first()).toBeVisible()
})

// ---------------------------------------------------------------------------
// Signing out and clearing: the leader steps down on purpose
// ---------------------------------------------------------------------------

for (const who of ['leader', 'follower'] as const) {
  test(`signing out in the ${who} tab signs every tab out, and signing in again brings the data back`, async ({ newDevice, allowProblem }) => {
    allowProblem(SIGN_OUT_NOISE)
    allowProblem(HAND_OVER_NOISE)
    const seeded = await seed(newDevice)
    const a = seeded.first
    const b = await openTab(a)
    const { leader, followers } = await expectElection([a, b])
    const actor = who === 'leader' ? leader : followers[0]

    await signOut(actor)
    for (const tab of [a, b]) await expectLoginScreen(tab)

    await login(actor, seeded.user)
    // The session is shared, so the other tab is signed in again with it.
    for (const tab of [a, b]) await expectAppReady(tab)
    await expectElection([a, b])
    for (const tab of [a, b]) await expectNotes(tab, seeded)
    await writeNote(actor, seeded, 'After Signing In Again')
    await expectNotes(actor === a ? b : a, seeded)
  })
}

test('clearing the account in one tab signs every tab out, and the data comes back from the server', async ({ newDevice, allowProblem }) => {
  allowProblem(SIGN_OUT_NOISE)
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  expect((await expectElection([a, b])).leader).toBe(a)

  await clearAccount(a)
  for (const tab of [a, b]) await expectLoginScreen(tab)

  await login(a, seeded.user)
  await a.getByText(LIBRARY).first().click()
  await expectNotes(a, seeded)
  await writeNote(a, seeded, 'After Clearing')
})

// ---------------------------------------------------------------------------
// Known bugs. Each of these is expected to fail; when one starts passing,
// Playwright reports it: remove its test.fail().
// ---------------------------------------------------------------------------

// KNOWN BUG. The tab that signs out closes its worker; the other tabs only
// learn that the session is gone and show the login screen. Their workers
// stay up, and one of them takes over as leader: the signed-out browser keeps
// the account's database open and keeps a sync loop running on it.
test('after signing out in one tab, no tab keeps the database open', async ({ newDevice, allowProblem }) => {
  test.fail()
  allowProblem(SIGN_OUT_NOISE)
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  await expectElection([a, b])

  await signOut(a)
  for (const tab of [a, b]) await expectLoginScreen(tab)

  await expect.poll(async () => (await topology(a)).nodes, { timeout: 15_000 }).toEqual([])
})

// KNOWN BUG, a consequence of the one above and the serious one. A tab that
// was signed out from another tab still has the first account's client. If
// someone else signs in on its login screen, the app reuses that client and
// shows them the first account's libraries. (Signing in after a reload, or
// in the tab that signed out, opens the right database.)
test('signing in as someone else in a tab signed out from another tab shows only their own libraries', async ({ newDevice, allowProblem }) => {
  test.fail()
  allowProblem(SIGN_OUT_NOISE)
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  await expectElection([a, b])
  const someoneElse = await createUser()
  await onboard(await newDevice('their own device'), someoneElse)

  await signOut(a)
  await expectLoginScreen(b)
  await signInHere(b, someoneElse)

  // Their account has no libraries yet.
  await expect(b.getByRole('heading', { name: 'No libraries yet' })).toBeVisible({ timeout: 15_000 })
  await expect(b.getByText(LIBRARY)).toHaveCount(0)
})

// KNOWN BUG. Signing out closes the worker with work still pending (the home
// page is always fetching), which is rejected with "Tributary worker
// connection is closed": console errors and two uncaught promise rejections
// in the tab that signed out, and sometimes "PGlite is closing" from the
// companion. The other tests allow these as SIGN_OUT_NOISE.
test('signing out leaves no errors behind', async ({ newDevice }) => {
  test.fail()
  const seeded = await seed(newDevice)
  await signOut(seeded.first)
  await expectLoginScreen(seeded.first)
  // Give the rejections time to surface before the fixture checks for them.
  await seeded.first.waitForTimeout(1_000)
})

// KNOWN BUG. "Clear" closes this tab's worker and deletes the account's
// IndexedDB database, but with another tab open that tab's worker takes over
// the database first and the delete stays blocked: the local data survives.
test('clearing the account removes its local database even with another tab open', async ({ newDevice, allowProblem }) => {
  test.fail()
  allowProblem(SIGN_OUT_NOISE)
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  await expectElection([a, b])
  expect(await localDatabases(a)).not.toEqual([])

  await clearAccount(a)
  for (const tab of [a, b]) await expectLoginScreen(tab)

  await expect.poll(() => localDatabases(a), { timeout: 15_000 }).toEqual([])
})

// KNOWN GAP. A tab only ever talks to its own worker. If that worker goes
// away while the tab stays (a crash, or the browser reclaiming memory), the
// other tabs elect a new leader and carry on, but the tab is left with
// nothing to answer it and never notices: every page in it waits forever.
test('a tab whose worker died recovers', async ({ newDevice, allowProblem }) => {
  test.fail()
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  expect((await expectElection([a, b])).leader).toBe(a)

  const worker = a.workers().find((w) => /tributary-worker/.test(w.url()))!
  await worker.evaluate(() => self.close())

  // The other tab takes over and is fine.
  expect((await expectElection([b])).leader).toBe(b)
  await expectNotes(b, seeded)

  await a.goto(seeded.libraryUrl)
  await expect(a.getByRole('heading', { name: 'Seed Note' })).toBeVisible({ timeout: 15_000 })
})
