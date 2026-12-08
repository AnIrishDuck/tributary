import { createHash } from 'node:crypto'
import type { BlobData } from 'tributary-client'
import type { AccountFixture } from './fixtures.js'

export interface SeedInput {
  fixture: AccountFixture
  authKey: string
  blobs: BlobData[]
}

const ROWS_PER_INSERT = 50

/** Quote a value as a SQL string literal. */
export function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function hexBytea(data: Uint8Array): string {
  return `decode('${Buffer.from(data).toString('hex')}', 'hex')`
}

/** Hash of the fixture definition, recorded in seed.sql so tests can tell when it is stale. */
export function fixtureHash(fixture: AccountFixture): string {
  return createHash('sha256').update(JSON.stringify(fixture)).digest('hex')
}

export const FIXTURE_HASH_PREFIX = '-- fixture-hash: '

/**
 * Render seed.sql: one confirmed email/password user, plus every stream entry
 * owned by that user. Entries keep their original signatures and hash chain,
 * so the edge functions and clients verify them like any other data.
 */
export function renderSeedSql({ fixture, authKey, blobs }: SeedInput): string {
  const uid = sqlString(fixture.userId)
  const email = sqlString(fixture.email)
  const lines: string[] = [
    '-- GENERATED FILE: do not edit. Source: supabase/preview-seed (npm run generate).',
    '-- Loaded into local and preview-branch databases only, never production.',
    `-- Test login for previews: ${fixture.email} / ${fixture.password}`,
    `${FIXTURE_HASH_PREFIX}${fixtureHash(fixture)}`,
    '',
    '-- Test user. The scribe app signs in with a key derived from the password',
    '-- (tributary-client deriveAuthKey), so that derived key is what gets hashed here.',
    '-- Token columns must be empty strings, not NULL, or Supabase Auth fails to load the user.',
    'INSERT INTO auth.users (',
    '  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,',
    '  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,',
    '  confirmation_token, email_change, email_change_token_new, recovery_token',
    ') VALUES (',
    `  '00000000-0000-0000-0000-000000000000', ${uid}, 'authenticated', 'authenticated', ${email},`,
    `  extensions.crypt(${sqlString(authKey)}, extensions.gen_salt('bf')), now(),`,
    `  '{"provider":"email","providers":["email"]}', '{}', now(), now(),`,
    `  '', '', '', ''`,
    ') ON CONFLICT (id) DO NOTHING;',
    '',
    'INSERT INTO auth.identities (',
    '  id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at',
    ') VALUES (',
    `  ${uid}, ${uid}, ${uid}, 'email',`,
    `  jsonb_build_object('sub', ${uid}, 'email', ${email}, 'email_verified', true),`,
    '  now(), now(), now()',
    ') ON CONFLICT DO NOTHING;',
    '',
  ]

  const byStream = new Map<string, BlobData[]>()
  for (const blob of blobs) {
    const list = byStream.get(blob.pubkey) ?? []
    list.push(blob)
    byStream.set(blob.pubkey, list)
  }

  for (const [pubkey, entries] of byStream) {
    entries.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
    lines.push(`-- Stream ${pubkey} (${entries.length} entries)`)
    for (let i = 0; i < entries.length; i += ROWS_PER_INSERT) {
      const chunk = entries.slice(i, i + ROWS_PER_INSERT)
      lines.push('INSERT INTO public.blobs (id, pubkey, data, hash, prior_hash, signature, sequence_number, owner_id) VALUES')
      lines.push(chunk.map(b => '  (' + [
        sqlString(b.id),
        sqlString(b.pubkey),
        hexBytea(b.data),
        sqlString(b.hash),
        sqlString(b.priorHash),
        sqlString(b.signature),
        String(b.sequenceNumber),
        uid,
      ].join(', ') + ')').join(',\n'))
      lines.push('ON CONFLICT (pubkey, id) DO NOTHING;')
    }
    lines.push('')
  }

  return lines.join('\n')
}
