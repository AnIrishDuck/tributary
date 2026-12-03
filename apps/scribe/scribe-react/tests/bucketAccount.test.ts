import { describe, it, expect, beforeEach } from 'vitest'
import { FakeS3 } from 'tributary-client'
import {
  type BucketAccount,
  accountKeyConfigKey,
  bucketUserId,
  clearBucketAccount,
  createBucketServer,
  createBucketStore,
  loadBucketAccount,
  loadBucketDraft,
  normalizeBucketConfig,
  saveBucketAccount,
} from '../src/storage/bucketAccount'

const validInput = {
  endpoint: 'https://abc123.r2.cloudflarestorage.com',
  bucket: 'my-notes',
  accessKeyId: 'key-id',
  secretAccessKey: 'secret',
}

describe('normalizeBucketConfig', () => {
  it('fills defaults and trims whitespace', () => {
    expect(normalizeBucketConfig({
      endpoint: '  https://abc123.r2.cloudflarestorage.com/  ',
      bucket: ' my-notes ',
      accessKeyId: ' key-id ',
      secretAccessKey: ' secret ',
    })).toEqual({
      endpoint: 'https://abc123.r2.cloudflarestorage.com',
      bucket: 'my-notes',
      region: 'auto',
      accessKeyId: 'key-id',
      secretAccessKey: 'secret',
      prefix: '',
    })
  })

  it('normalizes the prefix to end with a slash and not start with one', () => {
    expect(normalizeBucketConfig({ ...validInput, prefix: 'scribe' }).prefix).toBe('scribe/')
    expect(normalizeBucketConfig({ ...validInput, prefix: '/a/b/' }).prefix).toBe('a/b/')
    expect(normalizeBucketConfig({ ...validInput, prefix: '  ' }).prefix).toBe('')
  })

  it('keeps an explicit region and an endpoint path', () => {
    const config = normalizeBucketConfig({
      ...validInput,
      endpoint: 'https://s3.example.com/base/',
      region: 'us-east-1',
    })
    expect(config.region).toBe('us-east-1')
    expect(config.endpoint).toBe('https://s3.example.com/base')
  })

  it('requires https except for localhost', () => {
    expect(() => normalizeBucketConfig({ ...validInput, endpoint: 'http://s3.example.com' }))
      .toThrow('Endpoint must use https')
    expect(normalizeBucketConfig({ ...validInput, endpoint: 'http://localhost:9000' }).endpoint)
      .toBe('http://localhost:9000')
    expect(normalizeBucketConfig({ ...validInput, endpoint: 'http://127.0.0.1:9000' }).endpoint)
      .toBe('http://127.0.0.1:9000')
  })

  it('rejects unusable input with a clear message', () => {
    expect(() => normalizeBucketConfig({ ...validInput, endpoint: 'not a url' })).toThrow('Endpoint must be a full URL')
    expect(() => normalizeBucketConfig({ ...validInput, endpoint: '' })).toThrow('Endpoint must be a full URL')
    expect(() => normalizeBucketConfig({ ...validInput, endpoint: 'https://s3.example.com/?x=1' })).toThrow('query string')
    expect(() => normalizeBucketConfig({ ...validInput, endpoint: 'https://user:pw@s3.example.com' })).toThrow('credentials')
    expect(() => normalizeBucketConfig({ ...validInput, bucket: ' ' })).toThrow('Bucket name is required')
    expect(() => normalizeBucketConfig({ ...validInput, bucket: 'a/b' })).toThrow('must not contain "/"')
    expect(() => normalizeBucketConfig({ ...validInput, accessKeyId: '' })).toThrow('Access key ID and secret access key are required')
    expect(() => normalizeBucketConfig({ ...validInput, secretAccessKey: ' ' })).toThrow('Access key ID and secret access key are required')
  })
})

describe('bucketUserId', () => {
  const config = normalizeBucketConfig(validInput)

  it('is stable for the same location and account name, ignoring case and credentials', async () => {
    const id = await bucketUserId(config, 'alice@example.com')
    expect(id).toMatch(/^bucket-[0-9a-f]{32}$/)
    expect(await bucketUserId(config, 'Alice@Example.com')).toBe(id)
    expect(await bucketUserId({ ...config, accessKeyId: 'rotated', secretAccessKey: 'rotated' } as typeof config, 'alice@example.com')).toBe(id)
  })

  it('differs for another account name, bucket, endpoint or prefix', async () => {
    const id = await bucketUserId(config, 'alice')
    expect(await bucketUserId(config, 'bob')).not.toBe(id)
    expect(await bucketUserId({ ...config, bucket: 'other' }, 'alice')).not.toBe(id)
    expect(await bucketUserId({ ...config, endpoint: 'https://other.example.com' }, 'alice')).not.toBe(id)
    expect(await bucketUserId({ ...config, prefix: 'p/' }, 'alice')).not.toBe(id)
  })
})

describe('accountKeyConfigKey', () => {
  it('is case-insensitive in the account name', () => {
    expect(accountKeyConfigKey('Alice')).toBe(accountKeyConfigKey('alice'))
    expect(accountKeyConfigKey('alice')).not.toBe(accountKeyConfigKey('bob'))
  })
})

describe('bucket account persistence', () => {
  const account: BucketAccount = {
    config: normalizeBucketConfig({ ...validInput, prefix: 'scribe', region: 'us-east-1' }),
    accountName: 'alice@example.com',
    userId: 'bucket-0123',
    publicKey: 'pubkey',
  }

  beforeEach(() => {
    localStorage.clear()
  })

  it('has nothing stored initially', () => {
    expect(loadBucketAccount()).toBeNull()
    expect(loadBucketDraft()).toBeNull()
  })

  it('round-trips a saved account', () => {
    saveBucketAccount(account)
    expect(loadBucketAccount()).toEqual(account)
    // No draft while signed in
    expect(loadBucketDraft()).toBeNull()
  })

  it('clearing forgets the secret key but keeps the rest as a draft', () => {
    saveBucketAccount(account)
    clearBucketAccount()

    expect(loadBucketAccount()).toBeNull()
    expect(loadBucketDraft()).toEqual({
      endpoint: 'https://abc123.r2.cloudflarestorage.com',
      bucket: 'my-notes',
      region: 'us-east-1',
      accessKeyId: 'key-id',
      prefix: 'scribe/',
      accountName: 'alice@example.com',
    })
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.getItem(localStorage.key(i)!)).not.toContain('secret')
    }
  })

  it('clearing with nothing stored is a no-op', () => {
    clearBucketAccount()
    expect(loadBucketAccount()).toBeNull()
    expect(loadBucketDraft()).toBeNull()
  })

  it('ignores malformed stored values', () => {
    localStorage.setItem('scribe-bucket-account', 'not json')
    expect(loadBucketAccount()).toBeNull()
    localStorage.setItem('scribe-bucket-account', JSON.stringify({ config: { endpoint: 'x' }, accountName: 'a' }))
    expect(loadBucketAccount()).toBeNull()
    localStorage.setItem('scribe-bucket-draft', JSON.stringify({ endpoint: 1 }))
    expect(loadBucketDraft()).toBeNull()
  })
})

describe('createBucketServer', () => {
  it('talks to the configured bucket, under the configured prefix', async () => {
    const s3 = new FakeS3({ bucket: 'my-notes', accessKeyId: 'key-id' })
    const config = normalizeBucketConfig({ ...validInput, endpoint: s3.endpoint, prefix: 'scribe' })

    const server = createBucketServer(config, s3.fetch)
    expect(await server.setAccountConfig('k', 'v')).toBe(true)
    expect(await server.getAccountConfig()).toEqual([{ key: 'k', value: 'v' }])

    // Same bucket, different prefix: isolated
    const other = createBucketServer({ ...config, prefix: 'other/' }, s3.fetch)
    expect(await other.getAccountConfig()).toEqual([])

    // The data really is under the prefix
    const raw = createBucketStore({ ...config, prefix: '' }, s3.fetch)
    const keys = (await raw.list('')).objects.map(o => o.key)
    expect(keys).toHaveLength(1)
    expect(keys[0].startsWith('scribe/config/')).toBe(true)
  })
})
