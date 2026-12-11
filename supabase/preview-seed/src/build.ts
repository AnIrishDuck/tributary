import { PGlite } from '@electric-sql/pglite'
import { TributaryClient, TributaryStream, FakeServer, type BlobData } from 'tributary-client'
import * as base64url from 'urlsafe-base64'
import {
  syncedMigrations,
  localMigrations,
  createCollection,
  createNote,
  createNoteVersion,
} from 'scribe-data'
import { APP_ID, deriveAccountKeys, fixtureKeyPair, streamIdOf, type AccountKeys } from './account.js'
import type { AccountFixture, NoteFixture } from './fixtures.js'

export interface BuiltAccount {
  keys: AccountKeys
  libraries: Array<{ name: string; streamId: string }>
  /** Every stored stream entry, ordered by stream then sequence number. */
  blobs: BlobData[]
}

async function initLibrary(stream: TributaryStream, title: string): Promise<string> {
  await syncedMigrations(stream)
  await localMigrations(stream.local())
  const root = await createCollection(stream, { title, inserter: 'user' })
  return root.collection_uuid
}

async function addNotes(
  stream: TributaryStream,
  notes: NoteFixture[],
  collectionIds: Map<string, string>,
): Promise<void> {
  for (const note of notes) {
    let collectionId: string | undefined
    if (note.collection !== undefined) {
      collectionId = collectionIds.get(note.collection)
      if (!collectionId) {
        throw new Error(`Fixture note refers to unknown collection "${note.collection}"`)
      }
    }
    const created = await createNote(stream, {
      block_type: 'scribe/markdown',
      body: note.body,
      inserter: 'user',
      collection_id: collectionId,
    })
    for (const body of note.laterVersions ?? []) {
      await createNoteVersion(stream, created.block_uuid, { block_type: 'scribe/markdown', body, inserter: 'user' })
    }
  }
}

/**
 * Build the fixture account's streams through the real client and scribe-data
 * code paths, against an in-memory FakeServer (which enforces the same
 * signature and hash-chain checks as the edge function). The result is the
 * exact set of signed, encrypted entries the server would hold.
 */
export async function buildAccount(fixture: AccountFixture): Promise<BuiltAccount> {
  const server = new FakeServer()
  const db = new PGlite('memory://')
  const client = new TributaryClient({ server, db })
  try {
    const keys = await deriveAccountKeys(fixture.email, fixture.password)

    const home = await client.addWriteKey(APP_ID, keys.homeKeyPair.secretKey)
    const homeRoot = await initLibrary(home, fixture.homeName)
    await addNotes(home, fixture.homeNotes, new Map())

    const libraries: BuiltAccount['libraries'] = []
    for (const lib of fixture.libraries) {
      const keyPair = fixtureKeyPair(`${fixture.email}:${lib.name}`)
      const streamId = streamIdOf(keyPair.publicKey)
      const stream = await client.addWriteKey(APP_ID, keyPair.secretKey)
      const root = await initLibrary(stream, lib.name)

      const collectionIds = new Map<string, string>()
      for (const title of lib.collections ?? []) {
        const c = await createCollection(stream, { title, parent_collection_uuid: root, inserter: 'user' })
        collectionIds.set(title, c.collection_uuid)
      }
      await addNotes(stream, lib.notes, collectionIds)

      // Link the library from home, the same way scribe-data createLibrary does.
      await createCollection(home, {
        title: lib.name,
        parent_collection_uuid: homeRoot,
        inserter: 'user',
        linked_stream_id: streamId,
        linked_stream_key: base64url.encode(Buffer.from(keyPair.secretKey)),
      })
      libraries.push({ name: lib.name, streamId })
    }

    const blobs = server
      .getAllBlobs()
      .sort((a, b) => a.pubkey.localeCompare(b.pubkey) || a.sequenceNumber - b.sequenceNumber)

    return { keys, libraries, blobs }
  } finally {
    await db.close()
  }
}
