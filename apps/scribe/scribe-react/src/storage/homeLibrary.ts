import { TributaryClient } from 'tributary-client'
import { createHomeLibrary, getLibrary } from 'scribe-data'
import * as base64url from 'urlsafe-base64'
import { CONFIG } from '../config'

const SYNC_BATCH = 1000

/**
 * Make sure the account's home library exists and is registered on this
 * device, creating it on the account's very first sign-in.
 *
 * Hosted accounts get their home library when the password is first set.
 * Bucket accounts have no such signup step: the first sign-in with a new
 * account name is the signup, so the home library is created here instead.
 *
 * @returns 'created' if this call created the home library, 'existing' if it
 *   was already there (in the bucket or on this device).
 */
export async function ensureHomeLibrary(
  client: TributaryClient,
  keyPair: { publicKey: Uint8Array; secretKey: Uint8Array },
): Promise<'created' | 'existing'> {
  const streamId = base64url.encode(Buffer.from(keyPair.publicKey))
  const stream = await client.addWriteKey(CONFIG.APP_ID, keyPair.secretKey)

  // Pull everything another device may already have written before deciding
  // whether the library exists.
  for (;;) {
    const status = await stream.sync(SYNC_BATCH)
    if (status.error) {
      throw status.error
    }
    if (status.complete()) {
      break
    }
  }

  let hasLibrary = false
  try {
    hasLibrary = (await getLibrary(stream.local())) !== null
  } catch {
    // The collection table does not exist yet: nothing has been created.
  }

  if (hasLibrary) {
    if (await client.getHomeStream() !== streamId) {
      await client.setHomeStream(streamId)
    }
    return 'existing'
  }

  await createHomeLibrary(client, 'Home', keyPair)
  return 'created'
}
