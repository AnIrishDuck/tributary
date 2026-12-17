import { test, expect, createUser, onboard, login, createLibrary, addNote, editNote, openLibrary, goHome, navigate, libraryUrlOf, slowSync } from './helpers'

test('a note written on one device syncs to another, and edits sync back', async ({ newDevice }) => {
  const user = await createUser()

  // Device A: onboard, create a library and a note.
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Shared Library')
  await addNote(a, '# Hello From A\n\nWritten on device A.')
  const noteUrlOnA = a.url()

  // Device B: a separate browser profile with empty local storage. Everything
  // it shows has to come through the server.
  const b = await newDevice('device B')
  await login(b, user)
  await b.getByText('Shared Library').first().click()
  await b.getByText('Hello From A').first().click()
  await expect(b.getByText('Written on device A.')).toBeVisible()

  // Edit on B, then check A picks the new version up after a reload.
  await editNote(b, 'Written on device A.', '# Hello From A\n\nEdited on device B.')
  await expect(b.getByText('Edited on device B.')).toBeVisible()

  await a.goto(noteUrlOnA)
  await expect(async () => {
    await a.reload()
    await expect(a.getByText('Edited on device B.')).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 60_000 })
})

test('a synced library that is catching up says so, on the home page and in the library', async ({ newDevice }) => {
  test.setTimeout(300_000)
  // The sync loop fetches 10 blocks at a time and only knows it is behind
  // once a fetch leaves some over, so each backlog has to be more than 10.
  const BACKLOG = 12
  const user = await createUser()

  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Busy Library')
  await addNote(a, '# First Note\n\nAlready on both devices.')
  const libraryOnA = libraryUrlOf(a)
  let written = 0
  const writeBacklog = async () => {
    for (let i = 0; i < BACKLOG; i++) {
      await navigate(a, libraryOnA)
      await expect(a.getByRole('button', { name: 'Open menu' })).toBeVisible()
      await addNote(a, `# Backlog ${++written}\n\nWritten while B was away.`)
    }
  }

  // Device B syncs the library completely, so from here on it counts as synced.
  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Busy Library')
  await expect(b.getByRole('heading', { name: 'First Note', level: 3 })).toBeVisible()
  const libraryOnB = libraryUrlOf(b)
  await slowSync(b, 2_000)

  // B is away while A writes, then comes back to the home page.
  await b.goto('about:blank')
  await writeBacklog()
  await goHome(b)
  const card = b.getByRole('link').filter({ has: b.getByRole('heading', { name: 'Busy Library', level: 4 }) })
  await expect(card.getByText(/^Syncing \d+\/\d+$/)).toBeVisible({ timeout: 60_000 })
  await expect(card.getByText(/Syncing/)).toHaveCount(0, { timeout: 60_000 })

  // Away again, and this time B comes back straight into the library. What it
  // already has stays on screen while the banner reports the catch-up.
  await b.goto('about:blank')
  await writeBacklog()
  await b.goto(libraryOnB)
  const banner = b.getByText(/^Syncing: \d+\/\d+ blocks$/)
  await expect(banner).toBeVisible({ timeout: 60_000 })
  await expect(b.getByRole('heading', { name: 'First Note', level: 3 })).toBeVisible()
  await expect(b.getByRole('heading', { name: `Backlog ${written}`, level: 3 })).toBeVisible({ timeout: 60_000 })
  await expect(banner).toBeHidden()
})
