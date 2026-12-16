// End-to-end check of a running Supabase stack that was loaded with seed.sql:
// the real auth server, edge functions, RLS, and storage bucket, driven by
// the same client code the app uses. CI runs it against `supabase start`.
//
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_ANON_KEY=... npm run verify
//
// It WRITES to the target (a note, an account-config entry, a blob). It refuses
// non-local targets unless VERIFY_ALLOW_REMOTE=1, which is meant for preview
// branches only; production has no seed user, so sign-in would fail there anyway.
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import { TributaryClient, TributaryServer } from 'tributary-client'
import { createNote, getAllNotes } from 'scribe-data'
import nacl from 'tweetnacl'
import { APP_ID, deriveAccountKeys } from './account.js'
import { PREVIEW_ACCOUNT } from './fixtures.js'
import { readAccount, syncAll, type AccountSnapshot } from './readAccount.js'

const url = process.env.SUPABASE_URL?.replace(/\/$/, '')
const anonKey = process.env.SUPABASE_ANON_KEY
if (!url || !anonKey) {
  console.error('Set SUPABASE_URL and SUPABASE_ANON_KEY (see `supabase status -o env`).')
  process.exit(2)
}
const host = new URL(url).hostname
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && process.env.VERIFY_ALLOW_REMOTE !== '1') {
  console.error(`Refusing to write to ${host}. Set VERIFY_ALLOW_REMOTE=1 to target a preview branch.`)
  process.exit(2)
}
const functionsUrl = `${url}/functions/v1`

let failures = 0
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (err) {
    failures++
    console.error(`FAIL ${name}\n     ${(err as Error).stack ?? err}`)
  }
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function withClient<T>(server: TributaryServer, fn: (client: TributaryClient) => Promise<T>): Promise<T> {
  const db = new PGlite('memory://')
  try {
    return await fn(new TributaryClient({ server, db }))
  } finally {
    await db.close()
  }
}

function describeSnapshot(s: AccountSnapshot): string {
  return JSON.stringify({ home: s.homeName, libraries: s.libraries.map(l => [l.name, l.versions.length]) })
}

const keys = await deriveAccountKeys(PREVIEW_ACCOUNT.email, PREVIEW_ACCOUNT.password)
const expectedLibraries = PREVIEW_ACCOUNT.libraries.map(l => l.name).sort()
let accessToken = ''

await check('anonymous client can read the seeded streams through the stream function', async () => {
  const snapshot = await withClient(new TributaryServer(functionsUrl, anonKey), c => readAccount(c, keys.homeKeyPair))
  assert(snapshot.homeName === PREVIEW_ACCOUNT.homeName, `unexpected home: ${describeSnapshot(snapshot)}`)
  assert(JSON.stringify(snapshot.libraries.map(l => l.name).sort()) === JSON.stringify(expectedLibraries),
    `unexpected libraries: ${describeSnapshot(snapshot)}`)
  for (const lib of PREVIEW_ACCOUNT.libraries) {
    const expected = lib.notes.reduce((n, note) => n + 1 + (note.laterVersions?.length ?? 0), 0)
    const got = snapshot.libraries.find(l => l.name === lib.name)!.versions.length
    assert(got === expected, `library "${lib.name}" has ${got} note versions, expected ${expected}`)
  }
})

await check('seed user can sign in with the app-derived auth key', async () => {
  const supabase = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await supabase.auth.signInWithPassword({ email: PREVIEW_ACCOUNT.email, password: keys.authKey })
  if (error) throw error
  assert(data.session?.access_token, 'no session returned')
  assert(data.user?.id === PREVIEW_ACCOUNT.userId, `signed in as ${data.user?.id}, expected ${PREVIEW_ACCOUNT.userId}`)
  accessToken = data.session.access_token
})

function authedServer(): TributaryServer {
  assert(accessToken, 'requires a successful sign-in')
  const server = new TributaryServer(functionsUrl, anonKey)
  server.setWriteAuthToken(accessToken)
  return server
}

await check('requests without a user token cannot write', async () => {
  const anonymous = new TributaryServer(functionsUrl, anonKey)
  const pubkey = Buffer.from(nacl.sign.keyPair().publicKey).toString('base64url')
  let message = ''
  try {
    await anonymous.storeBlob(pubkey, new Uint8Array([1]), 'x', '', 'x', 1)
  } catch (err) {
    message = (err as Error).message
  }
  assert(message.includes('401'), `expected a 401 rejection, got: ${message || 'success'}`)
})

await check('signed-in user can append to a seeded library and read it back', async () => {
  const marker = `# Verify ${new Date().toISOString()}\n\nWritten by supabase/preview-seed verify.`
  const target = PREVIEW_ACCOUNT.libraries[0].name
  await withClient(authedServer(), async client => {
    const snapshot = await readAccount(client, keys.homeKeyPair)
    const lib = snapshot.libraries.find(l => l.name === target)
    assert(lib, `library "${target}" not found`)
    const stream = await client.get(APP_ID, lib.streamId)
    assert(stream, 'library stream not open')
    await createNote(stream, { block_type: 'scribe/markdown', body: marker, inserter: 'verify' })
  })
  // A brand-new client only sees the note if it reached the server.
  const found = await withClient(new TributaryServer(functionsUrl, anonKey), async client => {
    const snapshot = await readAccount(client, keys.homeKeyPair)
    const lib = snapshot.libraries.find(l => l.name === target)!
    const stream = await client.get(APP_ID, lib.streamId)
    await syncAll(stream!)
    return (await getAllNotes(stream!)).some(n => n.body === marker)
  })
  assert(found, 'the new note was not readable from a fresh client')
})

await check('signed-in user can store and read account config', async () => {
  const server = authedServer()
  const value = new Date().toISOString()
  assert(await server.setAccountConfig('previewVerify', value), 'setAccountConfig returned false')
  const entries = await server.getAccountConfig()
  assert(entries.some(e => e.key === 'previewVerify' && e.value === value), `config not stored: ${JSON.stringify(entries)}`)
})

await check('blob function can upload to and download from the tributary-blobs bucket', async () => {
  const data = nacl.randomBytes(64 * 1024)
  // The blob function records the uploader's Origin header as the blob's domain and
  // rejects uploads without one. Browsers send it automatically; from Node it is
  // passed explicitly.
  const origin = 'https://preview-verify.tributary.test'
  const { downloaded, domain } = await withClient(authedServer(), async client => {
    const home = await client.addWriteKey(APP_ID, keys.homeKeyPair.secretKey)
    const b = home.blob()
    const rootHash = await b.upload(data, origin)
    return { downloaded: await b.download(rootHash), domain: (await b.getMetadata(rootHash))?.domain }
  })
  assert(Buffer.from(downloaded).equals(Buffer.from(data)), 'downloaded blob differs from upload')
  assert(domain === origin, `blob recorded domain ${domain}, expected ${origin}`)
})

if (failures > 0) {
  console.error(`\n${failures} check(s) failed against ${url}`)
  process.exit(1)
}
console.log(`\nAll checks passed against ${url}`)
