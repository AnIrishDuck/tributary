import { randomUUID } from 'node:crypto'
import { test, expect, createUser, onboard, createLibrary, addNote, stack } from './helpers'

/** Fetches every stream entry the user uploaded, as raw bytes (service role, bypasses RLS). */
async function uploadedBlobs(ownerId: string): Promise<Buffer[]> {
  const { apiUrl, serviceRoleKey } = stack()
  const res = await fetch(`${apiUrl}/rest/v1/blobs?select=data&owner_id=eq.${ownerId}`, {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
  })
  expect(res.ok).toBe(true)
  const rows: { data: string }[] = await res.json()
  // bytea comes back hex-encoded: "\x0a1b..."
  return rows.map((r) => Buffer.from(r.data.replace(/^\\x/, ''), 'hex'))
}

test('the server only ever stores ciphertext', async ({ newDevice }) => {
  const user = await createUser()
  const page = await newDevice()
  await onboard(page, user)

  const libraryName = `Library ${randomUUID()}`
  const secret = `secret-${randomUUID()}`
  await createLibrary(page, libraryName)
  await addNote(page, `# Private Note\n\n${secret}`)
  await expect(page.getByText(secret)).toBeVisible()

  let blobs: Buffer[] = []
  await expect(async () => {
    blobs = await uploadedBlobs(user.id)
    expect(blobs.length).toBeGreaterThan(0)
  }).toPass({ timeout: 30_000 })

  for (const needle of [secret, libraryName, 'Private Note']) {
    for (const blob of blobs) {
      expect(blob.includes(Buffer.from(needle)), `plaintext "${needle}" found in a stored blob`).toBe(false)
    }
  }
})
