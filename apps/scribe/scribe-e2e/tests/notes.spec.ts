import { test, expect, createUser, onboard, createLibrary, addNote, editNote } from './helpers'

test('create a library and add a note', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)

  await createLibrary(page, 'Field Notes')
  await addNote(page, '# First Note\n\nThe original body.')

  await expect(page).toHaveURL(/\/first-note$/)
  await expect(page.getByRole('heading', { name: 'First Note' })).toBeVisible()
  await expect(page.getByText('The original body.')).toBeVisible()
  await expect(page.getByText(/version: \w+ \(1\/1\)/)).toBeVisible()
})

test('edit a note', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Field Notes')
  await addNote(page, '# First Note\n\nThe original body.')
  await page.reload()
  await expect(page.getByText('The original body.')).toBeVisible({ timeout: 60_000 })

  await editNote(page, 'The original body.', '# First Note\n\nThe edited body.')

  await expect(page.getByText('The edited body.')).toBeVisible()
  await expect(page.getByText('The original body.')).toHaveCount(0)
  await expect(page.getByText(/version: \w+ \(2\/2\)/)).toBeVisible()
})

// This was a known bug before worker mode: the editor showed the new-note
// template until the page was reloaded. The worker's sync companion marks a
// new library as synced without a reload, which fixed it.
test('editing a note straight after creating it shows the note', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Field Notes')
  await addNote(page, '# First Note\n\nThe original body.')

  await page.getByRole('link', { name: 'Edit' }).click()

  await expect(page.locator('.cm-content')).toContainText('The original body.', { timeout: 20_000 })
})

test('a new library appears on the home page', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)

  await createLibrary(page, 'Recipes')
  await page.goBack()

  await expect(page.getByText('Recipes').first()).toBeVisible()
})
