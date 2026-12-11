import { test, expect, createUser, onboard, login, createLibrary, addNote, editNote, MIGRATION_RACE } from './helpers'

test('a note written on one device syncs to another, and edits sync back', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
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
