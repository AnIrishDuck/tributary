import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PGlite } from '@electric-sql/pglite'
import { FakeS3, TributaryClient } from 'tributary-client'
import * as base64url from 'urlsafe-base64'
import { BucketLoginScreen, BucketUnlockScreen, type BucketLoginResult } from '../src/pages/BucketLoginScreen'
import { accountKeyConfigKey, createBucketServer, createBucketStore } from '../src/storage/bucketAccount'
import { CONFIG } from '../src/config'

const BUCKET = 'my-notes'
const ACCESS_KEY_ID = 'key-id'

function createBucket(options: { conditionalWrites?: boolean } = {}) {
  return new FakeS3({ bucket: BUCKET, accessKeyId: ACCESS_KEY_ID, ...options })
}

interface FormValues {
  endpoint?: string
  bucket?: string
  accessKeyId?: string
  secretAccessKey?: string
  prefix?: string
  accountName?: string
  password?: string
}

async function fillForm(user: ReturnType<typeof userEvent.setup>, s3: FakeS3, values: FormValues = {}) {
  const fields: Array<[string, string]> = [
    ['Endpoint', values.endpoint ?? s3.endpoint],
    ['Bucket', values.bucket ?? BUCKET],
    ['Folder prefix (optional)', values.prefix ?? ''],
    ['Access key ID', values.accessKeyId ?? ACCESS_KEY_ID],
    ['Secret access key', values.secretAccessKey ?? 'secret'],
    ['Account name', values.accountName ?? 'alice@example.com'],
    ['Password', values.password ?? 'correct horse'],
  ]
  for (const [label, value] of fields) {
    const input = screen.getByLabelText(label)
    await user.clear(input)
    if (value) await user.type(input, value)
  }
}

/** Render the screen, submit the form, and return what onConnect received (if anything). */
async function connect(s3: FakeS3, values: FormValues = {}) {
  const user = userEvent.setup()
  const results: BucketLoginResult[] = []
  const view = render(<BucketLoginScreen onConnect={r => results.push(r)} fetch={s3.fetch} />)
  await fillForm(user, s3, values)
  await user.click(screen.getByRole('button', { name: 'Connect' }))
  await waitFor(() => {
    if (results.length === 0 && !screen.queryByRole('alert')) {
      throw new Error('still connecting')
    }
  }, { timeout: 10000 })
  const error = screen.queryByRole('alert')?.textContent ?? null
  view.unmount()
  return { result: results[0] as BucketLoginResult | undefined, error }
}

async function listKeys(s3: FakeS3) {
  const store = createBucketStore({
    endpoint: s3.endpoint, bucket: BUCKET, region: 'auto',
    accessKeyId: ACCESS_KEY_ID, secretAccessKey: 'secret', prefix: '',
  }, s3.fetch)
  return (await store.list('')).objects.map(o => o.key)
}

describe('BucketLoginScreen', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('renders the connection form', () => {
    render(<BucketLoginScreen onConnect={() => {}} />)
    expect(screen.getByRole('heading', { name: 'Connect your storage bucket' })).toBeInTheDocument()
    expect(screen.getByLabelText('Region')).toHaveValue('auto')
    expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled()
    expect(screen.queryByText('Sign in with a Scribe account instead')).not.toBeInTheDocument()
  })

  it('connects to a bucket and returns the account and derived keys', async () => {
    const s3 = createBucket()
    const { result, error } = await connect(s3, { prefix: 'scribe' })

    expect(error).toBeNull()
    expect(result!.account.config).toEqual({
      endpoint: s3.endpoint,
      bucket: BUCKET,
      region: 'auto',
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: 'secret',
      prefix: 'scribe/',
    })
    expect(result!.account.accountName).toBe('alice@example.com')
    expect(result!.account.userId).toMatch(/^bucket-[0-9a-f]{32}$/)
    expect(result!.keyPair.secretKey).toHaveLength(64)
    expect(result!.storageKey).toHaveLength(32)
    expect(result!.account.publicKey).toBe(base64url.encode(Buffer.from(result!.keyPair.publicKey)))

    // The account's public key is registered in the bucket; the probe object is gone.
    const server = createBucketServer(result!.account.config, s3.fetch)
    expect(await server.getAccountConfig()).toEqual([
      { key: accountKeyConfigKey('alice@example.com'), value: result!.account.publicKey },
    ])
    const keys = await listKeys(s3)
    expect(keys).toHaveLength(1)
    expect(keys[0].startsWith('scribe/config/')).toBe(true)
  })

  it('derives the same account on a second device', async () => {
    const s3 = createBucket()
    const first = await connect(s3)
    const second = await connect(s3, { accountName: 'Alice@Example.com' })

    expect(second.error).toBeNull()
    expect(second.result!.account.publicKey).toBe(first.result!.account.publicKey)
    expect(second.result!.account.userId).toBe(first.result!.account.userId)
    expect(second.result!.storageKey).toEqual(first.result!.storageKey)
  })

  it('rejects a wrong password for an existing account without changing the bucket', async () => {
    const s3 = createBucket()
    const first = await connect(s3)
    const keysBefore = await listKeys(s3)

    const wrong = await connect(s3, { password: 'wrong password' })
    expect(wrong.result).toBeUndefined()
    expect(wrong.error).toBe('Incorrect password for this account name.')
    expect(await listKeys(s3)).toEqual(keysBefore)

    // A different account name in the same bucket is a separate account
    const bob = await connect(s3, { accountName: 'bob', password: 'wrong password' })
    expect(bob.error).toBeNull()
    expect(bob.result!.account.publicKey).not.toBe(first.result!.account.publicKey)
  })

  it('refuses a storage service that does not enforce conditional writes', async () => {
    const s3 = createBucket({ conditionalWrites: false })
    const { result, error } = await connect(s3)

    expect(result).toBeUndefined()
    expect(error).toMatch(/does not enforce conditional writes/)
    expect(await listKeys(s3)).toEqual([])
  })

  it('explains rejected credentials and unknown buckets', async () => {
    const s3 = createBucket()

    const badKey = await connect(s3, { accessKeyId: 'someone-else' })
    expect(badKey.result).toBeUndefined()
    expect(badKey.error).toMatch(/refused these credentials/)

    const badBucket = await connect(s3, { bucket: 'nope' })
    expect(badBucket.result).toBeUndefined()
    expect(badBucket.error).toMatch(/Bucket not found/)
  })

  it('explains an unreachable endpoint', async () => {
    const user = userEvent.setup()
    const s3 = createBucket()
    const unreachable: typeof fetch = async () => { throw new TypeError('Failed to fetch') }
    const results: BucketLoginResult[] = []
    render(<BucketLoginScreen onConnect={r => results.push(r)} fetch={unreachable} />)
    await fillForm(user, s3)
    await user.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not reach the bucket.*CORS/)
    expect(results).toEqual([])
    // The form is usable again
    expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled()
  })

  it('validates the form before contacting the bucket', async () => {
    const s3 = createBucket()

    expect((await connect(s3, { endpoint: 'http://insecure.example.com' })).error).toBe('Endpoint must use https')
    expect((await connect(s3, { secretAccessKey: '' })).error).toBe('Access key ID and secret access key are required')
    expect((await connect(s3, { accountName: '' })).error).toBe('Account name and password are required')
    expect((await connect(s3, { password: '' })).error).toBe('Account name and password are required')
    expect((await connect(s3, { accountName: 'a'.repeat(201) })).error).toMatch(/at most 200 characters/)

    expect(s3.requestCounts).toEqual({})
  })

  it('prefills from a draft, except the secret key and password', () => {
    render(
      <BucketLoginScreen
        onConnect={() => {}}
        draft={{
          endpoint: 'https://abc.r2.cloudflarestorage.com',
          bucket: 'saved-bucket',
          region: 'us-east-1',
          accessKeyId: 'saved-key',
          prefix: 'p/',
          accountName: 'alice',
        }}
      />
    )
    expect(screen.getByLabelText('Endpoint')).toHaveValue('https://abc.r2.cloudflarestorage.com')
    expect(screen.getByLabelText('Bucket')).toHaveValue('saved-bucket')
    expect(screen.getByLabelText('Region')).toHaveValue('us-east-1')
    expect(screen.getByLabelText('Folder prefix (optional)')).toHaveValue('p/')
    expect(screen.getByLabelText('Access key ID')).toHaveValue('saved-key')
    expect(screen.getByLabelText('Account name')).toHaveValue('alice')
    expect(screen.getByLabelText('Secret access key')).toHaveValue('')
    expect(screen.getByLabelText('Password')).toHaveValue('')
  })

  it('offers the hosted sign-in when available', async () => {
    const user = userEvent.setup()
    let switched = 0
    render(<BucketLoginScreen onConnect={() => {}} onUseHosted={() => { switched++ }} />)
    await user.click(screen.getByText('Sign in with a Scribe account instead'))
    expect(switched).toBe(1)
  })

  it('gives two devices a shared, syncing library using only the bucket', async () => {
    const s3 = createBucket()

    async function openDevice() {
      const { result } = await connect(s3)
      const client = new TributaryClient({
        server: createBucketServer(result!.account.config, s3.fetch),
        db: new PGlite('memory://'),
      })
      const stream = await client.addWriteKey(CONFIG.APP_ID, result!.keyPair.secretKey)
      return { stream, account: result!.account }
    }

    const laptop = await openDevice()
    await laptop.stream.query('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
    await laptop.stream.query("INSERT INTO notes VALUES (1, 'written on the laptop')")

    const phone = await openDevice()
    expect(phone.stream.getPublicKeyBase64()).toBe(laptop.account.publicKey)
    await phone.stream.sync(1000)
    expect((await phone.stream.query('SELECT body FROM notes')).rows).toEqual([{ body: 'written on the laptop' }])

    await phone.stream.query("INSERT INTO notes VALUES (2, 'written on the phone')")
    await laptop.stream.sync(1000)
    expect((await laptop.stream.query('SELECT body FROM notes ORDER BY id')).rows).toEqual([
      { body: 'written on the laptop' },
      { body: 'written on the phone' },
    ])
  })
})

describe('BucketUnlockScreen', () => {
  async function connectedAccount() {
    const s3 = createBucket()
    const { result } = await connect(s3)
    return result!
  }

  it('unlocks with the correct password', async () => {
    const user = userEvent.setup()
    const original = await connectedAccount()
    const results: BucketLoginResult[] = []
    render(<BucketUnlockScreen account={original.account} onUnlock={r => results.push(r)} onSignOut={() => {}} />)

    expect(screen.getByLabelText('Account name')).toHaveValue('alice@example.com')
    await user.type(screen.getByLabelText('Password'), 'correct horse')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(results).toHaveLength(1))
    expect(results[0].account).toEqual(original.account)
    expect(results[0].keyPair.secretKey).toEqual(original.keyPair.secretKey)
    expect(results[0].storageKey).toEqual(original.storageKey)
  })

  it('rejects an incorrect password', async () => {
    const user = userEvent.setup()
    const original = await connectedAccount()
    const results: BucketLoginResult[] = []
    render(<BucketUnlockScreen account={original.account} onUnlock={r => results.push(r)} onSignOut={() => {}} />)

    await user.type(screen.getByLabelText('Password'), 'not the password')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect password')
    expect(results).toEqual([])
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled()
  })

  it('offers to sign out instead', async () => {
    const user = userEvent.setup()
    const original = await connectedAccount()
    let signedOut = 0
    render(<BucketUnlockScreen account={original.account} onUnlock={() => {}} onSignOut={() => { signedOut++ }} />)
    await user.click(screen.getByText('Sign out'))
    expect(signedOut).toBe(1)
  })
})
