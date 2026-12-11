// Worker mode: the local database lives in the worker, so reading must keep
// working when the server is unreachable, and sync must recover afterwards.
import { test, expect, createUser, onboard, login, createLibrary, addNote, editNote, openLibrary, navigate, libraryUrlOf } from './helpers'

test('notes stay readable offline, and sync resumes when the connection returns', async ({ newDevice, allowProblem }) => {
  // Being offline is the point: failed requests and the errors they log are expected.
  allowProblem(/./)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Offline')
  await addNote(a, '# Offline Note\n\nReadable without a connection.')
  const noteUrl = a.url()

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Offline')
  await b.getByRole('heading', { name: 'Offline Note', level: 3 }).click()
  await expect(b.getByText('Readable without a connection.')).toBeVisible()

  // A goes offline and keeps browsing its local copy, across a reload.
  await a.context().setOffline(true)
  await expect(a.getByText("You're offline")).toBeVisible()
  await navigate(a, libraryUrlOf(a))
  await a.getByRole('heading', { name: 'Offline Note', level: 3 }).click()
  await expect(a.getByText('Readable without a connection.')).toBeVisible()

  // Meanwhile B edits the note.
  await editNote(b, 'Readable without a connection.', '# Offline Note\n\nEdited while A was offline.')
  await expect(b.getByText('Edited while A was offline.')).toBeVisible()

  // A comes back and catches up.
  await a.context().setOffline(false)
  await expect(async () => {
    await a.goto(noteUrl)
    await a.reload()
    await expect(a.getByText('Edited while A was offline.')).toBeVisible({ timeout: 8_000 })
  }).toPass({ timeout: 90_000 })
})
