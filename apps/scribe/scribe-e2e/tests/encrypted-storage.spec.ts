// Encrypted local storage: with the account setting on, the local database
// is opened through EncryptedIdbFs and the password is needed on every load.
import { randomUUID } from 'node:crypto'
import { test, expect, createUser, onboard, createLibrary, addNote, editNote, goHome, type TestUser } from './helpers'
import type { Page } from '@playwright/test'

/** Turns on "Encrypted storage" on the account page; the app reloads and asks for the password. */
async function enableEncryptedStorage(page: Page, user: TestUser): Promise<void> {
  await goHome(page)
  await page.getByRole('button', { name: 'Account menu' }).click()
  await page.getByRole('link', { name: 'Account' }).click()
  const toggle = page.getByRole('switch')
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await unlock(page, user)
}

/** Fills the password re-entry screen shown on every load when storage is encrypted. */
async function unlock(page: Page, user: TestUser): Promise<void> {
  const password = page.locator('input[type=password]')
  await expect(password).toBeVisible({ timeout: 60_000 })
  await password.fill(user.password)
  await page.locator('button[type=submit]').click()
  await expect(page.locator('input[type=password]')).toHaveCount(0, { timeout: 60_000 })
}

/** Every string and byte value stored in the device's IndexedDB, concatenated as latin1 text. */
async function dumpIndexedDb(page: Page): Promise<{ names: string[]; text: string }> {
  return page.evaluate(async () => {
    const out: string[] = []
    const names: string[] = []
    const visit = (v: unknown): void => {
      if (typeof v === 'string') out.push(v)
      else if (v instanceof ArrayBuffer) out.push(new TextDecoder('latin1').decode(v))
      else if (ArrayBuffer.isView(v)) out.push(new TextDecoder('latin1').decode(v as Uint8Array))
      else if (v && typeof v === 'object') for (const x of Object.values(v as object)) visit(x)
    }
    for (const info of await indexedDB.databases()) {
      if (!info.name) continue
      names.push(info.name)
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name!)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      for (const storeName of Array.from(db.objectStoreNames)) {
        const all = await new Promise<unknown[]>((res, rej) => {
          const r = db.transaction(storeName).objectStore(storeName).getAll()
          r.onsuccess = () => res(r.result)
          r.onerror = () => rej(r.error)
        })
        visit(all)
      }
      db.close()
    }
    return { names, text: out.join('\n') }
  })
}

test('with encrypted storage on, notes work, survive a reload and need the password again', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await enableEncryptedStorage(page, user)

  await goHome(page)
  await createLibrary(page, 'Vault')
  await addNote(page, '# Vault Note\n\nKept in an encrypted database.')
  await expect(page.getByText('Kept in an encrypted database.')).toBeVisible()

  await page.reload()
  await unlock(page, user)
  await expect(page.getByText('Kept in an encrypted database.')).toBeVisible({ timeout: 60_000 })
  await editNote(page, 'Kept in an encrypted database.', '# Vault Note\n\nEdited after unlocking.')
  await expect(page.getByText('Edited after unlocking.')).toBeVisible()
})

// KNOWN BUG, expected to fail. After a reload and unlock, a Postgres relation file holding
// the note's text is stored unencrypted in the "-encrypted" database. Likely
// cause: createEncryptedIdbfs().storeRemoteEntry only encrypts contents that
// are `instanceof Uint8Array`, and MEMFS keeps a file written in one go from
// the WASM heap as an Int8Array, which then goes to IndexedDB as it is.
// #254 has a fix. When this starts passing, Playwright reports it: remove
// test.fail().
test('with encrypted storage on, nothing readable is written to IndexedDB', async ({ newDevice }) => {
  test.fail()
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await enableEncryptedStorage(page, user)
  const secret = `secret-${randomUUID()}`
  const libraryName = `Vault ${randomUUID()}`
  await goHome(page)
  await createLibrary(page, libraryName)
  await addNote(page, `# Vault Note\n\n${secret}`)
  await expect(page.getByText(secret)).toBeVisible()
  // The plaintext only shows up once the database has been reopened.
  await page.reload()
  await unlock(page, user)
  await expect(page.getByText(secret)).toBeVisible({ timeout: 60_000 })

  const dump = await dumpIndexedDb(page)
  expect(dump.names.some((n) => n.includes('-encrypted')), `databases: ${dump.names.join(', ')}`).toBe(true)
  expect(dump.text.length).toBeGreaterThan(100_000)
  for (const needle of [secret, libraryName, 'Vault Note']) {
    expect(dump.text.includes(needle), `plaintext "${needle}" found in IndexedDB`).toBe(false)
  }
})

test('control: without encrypted storage the same check does find the note in IndexedDB', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  const secret = `secret-${randomUUID()}`
  await createLibrary(page, 'Plain')
  await addNote(page, `# Plain Note\n\n${secret}`)
  await page.reload()
  await expect(page.getByText(secret)).toBeVisible({ timeout: 60_000 })

  await expect(async () => {
    expect((await dumpIndexedDb(page)).text.includes(secret)).toBe(true)
  }).toPass({ timeout: 30_000 })
})

test('a wrong password does not unlock encrypted storage', async ({ newDevice, allowProblem }) => {
  allowProblem(/./)
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)
  await enableEncryptedStorage(page, user)
  await goHome(page)
  await createLibrary(page, 'Vault')

  await page.reload()
  const password = page.locator('input[type=password]')
  await expect(password).toBeVisible({ timeout: 60_000 })
  await password.fill('not the password')
  await page.locator('button[type=submit]').click()
  await page.waitForTimeout(4_000)
  await expect(page.getByText('Vault')).toHaveCount(0)
  await expect(page.locator('input[type=password]')).toBeVisible()
})
