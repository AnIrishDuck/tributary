import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto'
import { FakeServer } from 'tributary-client'
import { MIGRATIONS_DIR } from '../src/paths.js'

/**
 * The parts of a Supabase database that our migrations and seed depend on,
 * shaped like the real thing: the API roles, auth.uid()/auth.jwt(), the
 * auth.users/auth.identities columns the seed writes, and pgcrypto in the
 * `extensions` schema. The real schema is exercised in CI by `supabase start`
 * (see .github/workflows/ci.yml); this fake keeps the unit tests server-free.
 */
const SUPABASE_BASE = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN;
  CREATE SCHEMA extensions;
  CREATE EXTENSION pgcrypto SCHEMA extensions;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;
  CREATE TABLE auth.users (
    instance_id uuid,
    id uuid PRIMARY KEY,
    aud varchar(255),
    role varchar(255),
    email varchar(255),
    encrypted_password varchar(255),
    email_confirmed_at timestamptz,
    raw_app_meta_data jsonb,
    raw_user_meta_data jsonb,
    created_at timestamptz,
    updated_at timestamptz,
    confirmation_token varchar(255),
    email_change varchar(255),
    email_change_token_new varchar(255),
    recovery_token varchar(255)
  );
  CREATE TABLE auth.identities (
    provider_id text NOT NULL,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    identity_data jsonb NOT NULL,
    provider text NOT NULL,
    last_sign_in_at timestamptz,
    created_at timestamptz,
    updated_at timestamptz,
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    CONSTRAINT identities_provider_id_provider_unique UNIQUE (provider_id, provider)
  );
`

export async function createFakeSupabaseDb(): Promise<PGlite> {
  const db = new PGlite({ extensions: { pgcrypto } })
  await db.exec(SUPABASE_BASE)
  const migrations = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort()
  for (const file of migrations) {
    try {
      await db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'))
    } catch (err) {
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`)
    }
  }
  return db
}

interface BlobRow {
  id: string
  pubkey: string
  data: Uint8Array
  hash: string
  prior_hash: string
  signature: string
  sequence_number: number
}

/**
 * Replay the blobs table into a FakeServer. FakeServer.storeBlob re-checks
 * every signature and the hash chain, so this fails on any corrupt row.
 */
export async function serverFromDb(db: PGlite): Promise<FakeServer> {
  const { rows } = await db.query<BlobRow>(
    'SELECT id, pubkey, data, hash, prior_hash, signature, sequence_number FROM blobs ORDER BY pubkey, sequence_number',
  )
  const server = new FakeServer()
  for (const row of rows) {
    const ok = await server.storeBlob(row.pubkey, row.data, row.hash, row.prior_hash, row.signature, row.sequence_number)
    if (!ok) throw new Error(`Duplicate stream entry ${row.id}`)
  }
  return server
}
