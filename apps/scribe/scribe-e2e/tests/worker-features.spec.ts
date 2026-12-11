// Features whose work moved into the worker: indexing and search (the sync
// companion), blobs (images cross the worker boundary as bytes), collections
// and note links.
import { test, expect, createUser, onboard, login, createLibrary, addNote, openLibrary, navigate, libraryUrlOf, MIGRATION_RACE } from './helpers'
import type { Page } from '@playwright/test'

// A 1x1 red PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

async function search(page: Page, query: string): Promise<void> {
  await page.getByRole('button', { name: 'Search' }).click()
  await page.getByPlaceholder(/search/i).first().fill(query)
}

test('search finds a note by a word in its body, on the device that wrote it', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await createLibrary(page, 'Searchable')
  await addNote(page, '# Animals\n\nThe quick xylophonist zebra.')
  await navigate(page, libraryUrlOf(page))
  await addNote(page, '# Plants\n\nA quiet fern.')
  await navigate(page, libraryUrlOf(page))

  await search(page, 'xylophonist')

  await expect(page.getByRole('heading', { name: 'Animals', level: 3 })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Plants', level: 3 })).toHaveCount(0)
})

test('search finds a note on a second device, where the worker indexed it after sync', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Searchable')
  await addNote(a, '# Animals\n\nThe quick xylophonist zebra.')
  await navigate(a, libraryUrlOf(a))
  await addNote(a, '# Plants\n\nA quiet fern.')

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Searchable')
  await expect(b.getByRole('heading', { name: 'Plants', level: 3 })).toBeVisible()
  await search(b, 'xylophonist')

  await expect(b.getByRole('heading', { name: 'Animals', level: 3 })).toBeVisible()
  await expect(b.getByRole('heading', { name: 'Plants', level: 3 })).toHaveCount(0)
})

test('an image uploaded on one device displays on another', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Pictures')
  await a.getByRole('button', { name: 'Open menu' }).click()
  await a.getByRole('link', { name: 'Add Image' }).click()
  await a.locator('input[type=file]').setInputFiles({ name: 'red-dot.png', mimeType: 'image/png', buffer: PNG })
  await a.getByRole('textbox', { name: /slug/i }).fill('red-dot')
  await a.getByRole('textbox', { name: /title/i }).fill('Red Dot')
  await a.getByRole('button', { name: 'Save Image' }).click()
  await expect(a).toHaveURL(/red-dot$/, { timeout: 60_000 })
  const decoded = (page: Page) => page.locator('main img').first().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)
  await expect(async () => expect(await decoded(a)).toBe(1)).toPass({ timeout: 30_000 })

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Pictures')
  await b.getByText('Red Dot').first().click()
  await expect(async () => expect(await decoded(b)).toBe(1)).toPass({ timeout: 60_000 })
})

test('a collection and a note inside it sync to a second device', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Nested')
  await a.getByRole('button', { name: 'Open menu' }).click()
  await a.getByRole('link', { name: 'Add Collection' }).click()
  await a.getByPlaceholder('Enter collection title...').fill('Recipes')
  await a.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(a.getByRole('button', { name: 'Edit collection' })).toHaveText('Recipes', { timeout: 60_000 })
  await addNote(a, '# Soup\n\nBoil water.')
  await expect(a).toHaveURL(/recipes\/soup$/)

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Nested')
  await b.getByText('Recipes').first().click()
  await b.getByRole('heading', { name: 'Soup', level: 3 }).click()
  await expect(b.getByText('Boil water.')).toBeVisible()
})

test('two libraries both sync to a second device, each with its own notes', async ({ newDevice, allowProblem }) => {
  allowProblem(MIGRATION_RACE)
  const user = await createUser()
  const a = await newDevice('device A')
  await onboard(a, user)
  await createLibrary(a, 'Work')
  await addNote(a, '# Agenda\n\nMonday meeting.')
  await a.goto(new URL('#/', a.url()).href)
  await createLibrary(a, 'Home Life')
  await addNote(a, '# Groceries\n\nMilk and eggs.')

  const b = await newDevice('device B')
  await login(b, user)
  await openLibrary(b, 'Work')
  await expect(b.getByRole('heading', { name: 'Agenda', level: 3 })).toBeVisible()
  await expect(b.getByRole('heading', { name: 'Groceries', level: 3 })).toHaveCount(0)
  await b.goto(new URL('#/', b.url()).href)
  await openLibrary(b, 'Home Life')
  await b.getByRole('heading', { name: 'Groceries', level: 3 }).click()
  await expect(b.getByText('Milk and eggs.')).toBeVisible()
})
