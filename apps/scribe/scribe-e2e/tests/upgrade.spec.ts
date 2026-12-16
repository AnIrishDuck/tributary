// A new release of the app arrives while tabs of the old one are still open.
//
// Tabs of one browser share a database through whichever tab's worker is
// leader, so after a deploy two versions of the app meet on it: a tab that
// loaded before the deploy keeps running the old code (page and worker), and
// a tab loaded after it runs the new code. Either of them can be the leader.
//
// The "future" build is the real app plus a new local migration and a new
// synced migration (see future/vite.config.ts). deploy() switches one browser
// to it the way a real deploy would be seen: through the service worker, with
// already open tabs untouched.
import { test, expect, createLibrary, addNote, login } from './helpers'
import {
  seed, openTab, openTabOn, reloadOnto, deploy, buildOf, expectElection, expectNotes, expectNotesOnServer, writeNote,
  databaseState, HAND_OVER_NOISE, FUTURE_LOCAL_MIGRATION, FUTURE_SYNCED_MIGRATION, type DatabaseState,
} from './tabs'
import type { Page } from '@playwright/test'

/** Stream ids of the libraries whose local schema has had the future migration. */
function migrated(state: DatabaseState): string[] {
  return Object.entries(state.libraries)
    .filter(([, lib]) => lib.localMigrations?.includes(FUTURE_LOCAL_MIGRATION))
    .map(([id]) => id)
    .sort()
}

async function expectAllLibrariesMigrated(page: Page): Promise<void> {
  await expect(async () => {
    const state = await databaseState(page)
    expect(Object.keys(state.libraries).length, 'home and the seeded library').toBeGreaterThanOrEqual(2)
    expect(migrated(state)).toEqual(Object.keys(state.libraries).sort())
  }).toPass({ timeout: 60_000 })
}

test('a tab on the new release works next to a leader still on the old one', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first

  await deploy(a, 'future')
  const b = await openTabOn(a, 'future')

  // The open tab was not touched by the deploy, and it still leads: the new
  // tab's page is future code talking to an old worker and an old companion.
  expect(await buildOf(a)).toBe('current')
  expect(await buildOf(b)).toBe('future')
  expect((await expectElection([a, b])).leader).toBe(a)

  await expectNotes(b, seeded)
  await writeNote(b, seeded, 'From The New Release')
  await writeNote(a, seeded, 'From The Old Release')
  for (const tab of [a, b]) await expectNotes(tab, seeded)
  await expectNotesOnServer(newDevice, seeded)
})

test('when the old leader closes, a tab on the new release takes over and migrates every library', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  await deploy(a, 'future')
  const b = await openTabOn(a, 'future')
  expect((await expectElection([a, b])).leader).toBe(a)

  await a.close()

  // Now the worker and its companion are future code too.
  expect((await expectElection([b])).leader).toBe(b)
  await expectAllLibrariesMigrated(b)
  await expectNotes(b, seeded)
  await writeNote(b, seeded, 'After The Upgrade')
  await expectNotesOnServer(newDevice, seeded)
})

test('a tab still on the old release works under a leader on the new one', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  await deploy(a, 'future')
  const b = await openTabOn(a, 'future')
  await a.close()
  await expectAllLibrariesMigrated(b)

  // An old-release tab can join after a new-release one: the release is
  // rolled back, or a service worker serves the old build from its cache.
  await deploy(b, 'current')
  const c = await openTabOn(b, 'current')
  expect(await buildOf(b)).toBe('future')
  expect((await expectElection([b, c])).leader).toBe(b)

  // The old page finds migrations it has never heard of, and carries on.
  await expectNotes(c, seeded)
  await writeNote(c, seeded, 'Old Release Under New Leader')
  await writeNote(b, seeded, 'New Leader')
  for (const tab of [b, c]) await expectNotes(tab, seeded)
  await expectNotesOnServer(newDevice, seeded)
})

test('reloading the tabs one at a time moves the whole browser to the new release', async ({ newDevice, allowProblem }) => {
  allowProblem(HAND_OVER_NOISE)
  const seeded = await seed(newDevice)
  const a = seeded.first
  const b = await openTab(a)
  expect((await expectElection([a, b])).leader).toBe(a)

  await deploy(a, 'future')

  // The leader reloads first: it comes back on the new release as a follower
  // of the tab that is still on the old one.
  await reloadOnto(a, 'future')
  expect((await expectElection([a, b])).leader).toBe(b)
  expect(await buildOf(b)).toBe('current')
  await writeNote(a, seeded, 'Half Way Through')
  await expectNotes(b, seeded)

  // Then the other one: leadership moves to the tab already on the new release.
  await reloadOnto(b, 'future')
  expect((await expectElection([a, b])).leader).toBe(a)
  await expectAllLibrariesMigrated(a)
  await writeNote(b, seeded, 'All On The New Release')
  for (const tab of [a, b]) await expectNotes(tab, seeded)
  await expectNotesOnServer(newDevice, seeded)
})

test('a release can be rolled back after it has migrated the database', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first
  await deploy(a, 'future')
  await reloadOnto(a, 'future')
  await expectAllLibrariesMigrated(a)
  await writeNote(a, seeded, 'Written By The New Release')

  await deploy(a, 'current')
  await reloadOnto(a, 'current')

  // The old release leads a database the new one has migrated.
  expect((await expectElection([a])).leader).toBe(a)
  await expectNotes(a, seeded)
  await writeNote(a, seeded, 'Written After The Rollback')
  const state = await databaseState(a)
  expect(migrated(state), 'the rollback leaves the newer schema in place').toEqual(Object.keys(state.libraries).sort())
  await expectNotesOnServer(newDevice, seeded)
})

test('a library created by the new release opens in an old tab and on an old device', async ({ newDevice }) => {
  const seeded = await seed(newDevice)
  const a = seeded.first
  await deploy(a, 'future')
  const b = await openTabOn(a, 'future')
  expect((await expectElection([a, b])).leader).toBe(a)

  // Its synced schema has a migration (and a column) the old release lacks.
  await createLibrary(b, 'Future Library')
  const libraryId = /#\/pk\/([^/]+)/.exec(b.url())![1]
  await addNote(b, '# Future Note\n\nWritten into the future schema.')
  const noteUrl = b.url()
  expect((await databaseState(b)).libraries[libraryId]?.syncedMigrations).toContain(FUTURE_SYNCED_MIGRATION)

  // The old tab reads it from the shared database...
  await a.goto(noteUrl)
  await expect(a.getByText('Written into the future schema.')).toBeVisible({ timeout: 60_000 })

  // ...and an old-release device replays it from the server.
  const other = await newDevice('old device')
  await login(other, seeded.user)
  expect(await buildOf(other)).toBe('current')
  await other.getByText('Future Library').first().click()
  await other.getByText('Future Note').first().click()
  await expect(other.getByText('Written into the future schema.')).toBeVisible({ timeout: 60_000 })
})

// KNOWN GAP, expected to fail. A library's local migrations are run by the
// leader's companion (scribeSyncCompanion), with the leader's code. The home
// library is the exception: every tab migrates it itself when it shows the
// home page. So while a tab on the old release leads, a tab on the new
// release gets its new local tables in the home library only; in every other
// library it runs new page code against the old local schema, until the old
// tab is closed or reloaded and a new-release worker takes over (the tests
// above). A release whose pages query a new local table would fail in that
// window.
// When this starts passing, Playwright reports it: remove test.fail().
test('a tab on the new release has its local migrations in every library, whoever leads', async ({ newDevice }) => {
  test.fail()
  const seeded = await seed(newDevice)
  const a = seeded.first
  await deploy(a, 'future')
  const b = await openTabOn(a, 'future', seeded.libraryUrl)
  expect((await expectElection([a, b])).leader).toBe(a)
  // The new-release tab has the library open and has written to it.
  await writeNote(b, seeded, 'From The New Release')

  await expect(async () => {
    const state = await databaseState(b)
    expect(migrated(state)).toEqual(Object.keys(state.libraries).sort())
  }).toPass({ timeout: 15_000 })
})
