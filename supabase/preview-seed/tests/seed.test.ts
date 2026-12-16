import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { TributaryClient } from 'tributary-client'
import { PREVIEW_ACCOUNT, type AccountFixture } from '../src/fixtures.js'
import { deriveAccountKeys, fixtureKeyPair, streamIdOf, type AccountKeys } from '../src/account.js'
import { buildAccount } from '../src/build.js'
import { readAccount, type AccountSnapshot } from '../src/readAccount.js'
import { renderSeedSql, fixtureHash, sqlString, FIXTURE_HASH_PREFIX } from '../src/sql.js'
import { SEED_PATH } from '../src/paths.js'
import { createFakeSupabaseDb, serverFromDb } from './fakeSupabase.js'

function expectSnapshotMatchesFixture(snapshot: AccountSnapshot, fixture: AccountFixture) {
  expect(snapshot.homeName).toBe(fixture.homeName)
  expect(snapshot.homeVersions.map(n => n.body)).toEqual(fixture.homeNotes.flatMap(n => [n.body, ...(n.laterVersions ?? [])]))
  expect(snapshot.libraries.map(l => l.name).sort()).toEqual(fixture.libraries.map(l => l.name).sort())
  for (const lib of fixture.libraries) {
    const got = snapshot.libraries.find(l => l.name === lib.name)!
    expect(got.streamId).toBe(streamIdOf(fixtureKeyPair(`${fixture.email}:${lib.name}`).publicKey))
    const expectedBodies = lib.notes.flatMap(n => [n.body, ...(n.laterVersions ?? [])]).sort()
    expect(got.versions.map(n => n.body).sort()).toEqual(expectedBodies)
  }
}

async function readFromDb(db: PGlite, keys: AccountKeys): Promise<AccountSnapshot> {
  const server = await serverFromDb(db)
  const local = new PGlite('memory://')
  try {
    return await readAccount(new TributaryClient({ server, db: local }), keys.homeKeyPair)
  } finally {
    await local.close()
  }
}

describe('committed supabase/seed.sql', () => {
  const seedSql = readFileSync(SEED_PATH, 'utf8')
  let db: PGlite
  let keys: AccountKeys

  beforeAll(async () => {
    keys = await deriveAccountKeys(PREVIEW_ACCOUNT.email, PREVIEW_ACCOUNT.password)
    db = await createFakeSupabaseDb()
    await db.exec(seedSql)
  })

  afterAll(async () => {
    await db?.close()
  })

  it('was generated from the current fixtures (run `npm run generate` if this fails)', () => {
    const line = seedSql.split('\n').find(l => l.startsWith(FIXTURE_HASH_PREFIX))
    expect(line?.slice(FIXTURE_HASH_PREFIX.length)).toBe(fixtureHash(PREVIEW_ACCOUNT))
  })

  it('creates a confirmed user whose password is the app-derived auth key', async () => {
    const { rows } = await db.query<{ email: string; confirmed: boolean; matches: boolean; wrong: boolean }>(
      `SELECT email,
              email_confirmed_at IS NOT NULL AS confirmed,
              encrypted_password = extensions.crypt($2, encrypted_password) AS matches,
              encrypted_password = extensions.crypt($3, encrypted_password) AS wrong
         FROM auth.users WHERE id = $1`,
      [PREVIEW_ACCOUNT.userId, keys.authKey, PREVIEW_ACCOUNT.password],
    )
    expect(rows).toEqual([{ email: PREVIEW_ACCOUNT.email, confirmed: true, matches: true, wrong: false }])
  })

  it('creates an email identity for the user', async () => {
    const { rows } = await db.query<{ provider: string; email: string }>(
      `SELECT provider, identity_data->>'email' AS email FROM auth.identities WHERE user_id = $1`,
      [PREVIEW_ACCOUNT.userId],
    )
    expect(rows).toEqual([{ provider: 'email', email: PREVIEW_ACCOUNT.email }])
  })

  it('stores every stream entry as owned by the test user', async () => {
    const { rows } = await db.query<{ owner_id: string | null; n: number }>(
      'SELECT owner_id, count(*)::int AS n FROM blobs GROUP BY owner_id',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].owner_id).toBe(PREVIEW_ACCOUNT.userId)
    expect(rows[0].n).toBeGreaterThan(0)
  })

  it('includes the home stream derived from the test password', async () => {
    const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM blobs WHERE pubkey = $1', [keys.homeStreamId])
    expect(rows[0].n).toBeGreaterThan(0)
  })

  it('holds valid signed hash chains that a logged-in client can read', async () => {
    expectSnapshotMatchesFixture(await readFromDb(db, keys), PREVIEW_ACCOUNT)
  })

  it('can be loaded twice without errors', async () => {
    await db.exec(seedSql)
    const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM auth.users')
    expect(rows[0].n).toBe(1)
  })
})

describe('seed generation', () => {
  it('round-trips a freshly generated account through SQL', async () => {
    const built = await buildAccount(PREVIEW_ACCOUNT)
    const db = await createFakeSupabaseDb()
    try {
      await db.exec(renderSeedSql({ fixture: PREVIEW_ACCOUNT, authKey: built.keys.authKey, blobs: built.blobs }))
      const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM blobs')
      expect(rows[0].n).toBe(built.blobs.length)
      expectSnapshotMatchesFixture(await readFromDb(db, built.keys), PREVIEW_ACCOUNT)
    } finally {
      await db.close()
    }
  })

  it('handles quotes and sub-collections in fixture content', async () => {
    const fixture: AccountFixture = {
      userId: '00000000-0000-4000-8000-000000000001',
      email: "o'brien@tributary.test",
      password: "it's a secret",
      homeName: "O'Brien's home",
      homeNotes: [{ body: "# It's here\n\n'quoted' text" }],
      libraries: [{ name: "Bob's notes", collections: ["Bob's folder"], notes: [{ body: "# Bob's note", collection: "Bob's folder" }] }],
    }
    const built = await buildAccount(fixture)
    const db = await createFakeSupabaseDb()
    try {
      await db.exec(renderSeedSql({ fixture, authKey: built.keys.authKey, blobs: built.blobs }))
      expectSnapshotMatchesFixture(await readFromDb(db, built.keys), fixture)
    } finally {
      await db.close()
    }
  })

  it('rejects notes filed in a collection that does not exist', async () => {
    const fixture: AccountFixture = {
      ...PREVIEW_ACCOUNT,
      libraries: [{ name: 'Broken', notes: [{ body: '# Lost', collection: 'Nowhere' }] }],
    }
    await expect(buildAccount(fixture)).rejects.toThrow('unknown collection "Nowhere"')
  })

  it('quotes SQL strings', () => {
    expect(sqlString("a'b''c")).toBe("'a''b''''c'")
  })
})
