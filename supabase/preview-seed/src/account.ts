import nacl from 'tweetnacl'
import * as base64url from 'urlsafe-base64'
import { deriveAuthKey, deriveStreamSeed } from 'tributary-client'

/** App id used by scribe for all of its streams. */
export const APP_ID = 'scribe'

export interface AccountKeys {
  email: string
  /** What the app sends to Supabase Auth as the "password". */
  authKey: string
  /** Home library key pair, derived from the password exactly as the app does. */
  homeKeyPair: nacl.SignKeyPair
  homeStreamId: string
}

export function streamIdOf(publicKey: Uint8Array): string {
  return base64url.encode(Buffer.from(publicKey))
}

/** Derive the keys the scribe app derives at login (apps/scribe/scribe-react/src/App.tsx). */
export async function deriveAccountKeys(email: string, password: string): Promise<AccountKeys> {
  const [authKey, homeSeed] = await Promise.all([
    deriveAuthKey(password, email),
    deriveStreamSeed(password, email, APP_ID),
  ])
  const homeKeyPair = nacl.sign.keyPair.fromSeed(homeSeed)
  return { email, authKey, homeKeyPair, homeStreamId: streamIdOf(homeKeyPair.publicKey) }
}

/**
 * Deterministic key pair for a fixture library, so its stream id stays the
 * same every time the seed is regenerated. The app itself uses random keys
 * for new libraries; determinism here only makes seeds easier to reason about.
 */
export function fixtureKeyPair(label: string): nacl.SignKeyPair {
  const seed = nacl.hash(new TextEncoder().encode(`tributary-preview-seed:${label}`)).slice(0, 32)
  return nacl.sign.keyPair.fromSeed(seed)
}
