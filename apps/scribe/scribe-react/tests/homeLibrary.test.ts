import { describe, it, expect } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import nacl from 'tweetnacl'
import * as base64url from 'urlsafe-base64'
import { FakeS3, TributaryClient } from 'tributary-client'
import { createLibrary, getHomeCollections, getLibrary } from 'scribe-data'
import { ensureHomeLibrary } from '../src/storage/homeLibrary'
import { createBucketServer, normalizeBucketConfig } from '../src/storage/bucketAccount'
import { CONFIG } from '../src/config'

function createBucket() {
  const s3 = new FakeS3({ bucket: 'notes', accessKeyId: 'key-id' })
  const config = normalizeBucketConfig({
    endpoint: s3.endpoint, bucket: 'notes', accessKeyId: 'key-id', secretAccessKey: 'secret',
  })
  /** A fresh device: empty local database, connected to the same bucket. */
  const device = () => new TributaryClient({
    server: createBucketServer(config, s3.fetch),
    db: new PGlite('memory://'),
  })
  return { device }
}

async function rootCollections(client: TributaryClient, streamId: string) {
  const stream = (await client.get(CONFIG.APP_ID, streamId))!
  const result = await stream.local().query('SELECT title FROM collection WHERE parent_collection_uuid IS NULL', [])
  return result.rows
}

describe('ensureHomeLibrary', () => {
  it('creates the home library on the first sign-in of a new account', async () => {
    const { device } = createBucket()
    const keyPair = nacl.sign.keyPair()
    const streamId = base64url.encode(Buffer.from(keyPair.publicKey))
    const client = device()

    expect(await ensureHomeLibrary(client, keyPair)).toBe('created')

    expect(await client.getHomeStream()).toBe(streamId)
    expect(await rootCollections(client, streamId)).toEqual([{ title: 'Home' }])
    expect(await getHomeCollections(client)).toEqual([])
  })

  it('is idempotent on the same device', async () => {
    const { device } = createBucket()
    const keyPair = nacl.sign.keyPair()
    const streamId = base64url.encode(Buffer.from(keyPair.publicKey))
    const client = device()

    await ensureHomeLibrary(client, keyPair)
    expect(await ensureHomeLibrary(client, keyPair)).toBe('existing')
    expect(await rootCollections(client, streamId)).toEqual([{ title: 'Home' }])
  })

  it('adopts the existing home library on a second device instead of creating another', async () => {
    const { device } = createBucket()
    const keyPair = nacl.sign.keyPair()
    const streamId = base64url.encode(Buffer.from(keyPair.publicKey))

    const laptop = device()
    await ensureHomeLibrary(laptop, keyPair)
    const laptopHome = (await laptop.get(CONFIG.APP_ID, streamId))!
    const { streamId: notesId } = await createLibrary(laptop, 'Field Notes', laptopHome)

    const phone = device()
    expect(await ensureHomeLibrary(phone, keyPair)).toBe('existing')
    expect(await phone.getHomeStream()).toBe(streamId)
    expect(await rootCollections(phone, streamId)).toEqual([{ title: 'Home' }])

    // The library created on the laptop is visible on the phone
    const collections = await getHomeCollections(phone)
    expect(collections!.map(c => c.libraryId)).toEqual([notesId])

    // ...and the phone can add its own, which the laptop then sees
    const phoneHome = (await phone.get(CONFIG.APP_ID, streamId))!
    await createLibrary(phone, 'Recipes', phoneHome)
    await laptopHome.sync(1000)
    const titles = (await laptopHome.query(
      'SELECT title FROM collection WHERE parent_collection_uuid IS NOT NULL ORDER BY title', [],
    )).rows
    expect(titles).toEqual([{ title: 'Field Notes' }, { title: 'Recipes' }])
    expect((await getLibrary(laptopHome))!.title).toBe('Home')
  })

  it('keeps separate accounts in one bucket separate', async () => {
    const { device } = createBucket()
    const alice = nacl.sign.keyPair()
    const bob = nacl.sign.keyPair()

    const aliceClient = device()
    await ensureHomeLibrary(aliceClient, alice)
    const aliceId = base64url.encode(Buffer.from(alice.publicKey))
    await createLibrary(aliceClient, 'Private', (await aliceClient.get(CONFIG.APP_ID, aliceId))!)

    const bobClient = device()
    expect(await ensureHomeLibrary(bobClient, bob)).toBe('created')
    expect(await getHomeCollections(bobClient)).toEqual([])
  })
})
