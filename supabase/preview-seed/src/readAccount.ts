import { TributaryClient, TributaryStream } from 'tributary-client'
import { getLibrary, getLinkedLibraries, getAllNotes, type Note } from 'scribe-data'
import nacl from 'tweetnacl'
import { APP_ID } from './account.js'

export interface LibrarySnapshot {
  name: string
  streamId: string
  /** Every note version in the library. */
  versions: Note[]
}

export interface AccountSnapshot {
  homeName: string | null
  homeVersions: Note[]
  libraries: LibrarySnapshot[]
}

/** Pull every entry of a stream from the server. */
export async function syncAll(stream: TributaryStream): Promise<void> {
  for (let i = 0; i < 10_000; i++) {
    const status = await stream.sync(1000)
    if (status.error) throw status.error
    if (status.complete()) return
  }
  throw new Error(`Stream ${stream.getId()} did not finish syncing`)
}

/**
 * Read an account the way the scribe app does after login: open the home
 * stream with the password-derived key, then follow its linked libraries.
 */
export async function readAccount(
  client: TributaryClient,
  homeKeyPair: nacl.SignKeyPair,
): Promise<AccountSnapshot> {
  const home = await client.addWriteKey(APP_ID, homeKeyPair.secretKey)
  await syncAll(home)

  const root = await getLibrary(home)
  const homeVersions = root ? await getAllNotes(home) : []
  const libraries: LibrarySnapshot[] = []
  for (const link of root ? await getLinkedLibraries(home) : []) {
    if (!link.linked_stream_id || !link.linked_stream_key) continue
    const stream = await client.addWriteKey(APP_ID, link.linked_stream_key)
    await syncAll(stream)
    libraries.push({ name: link.title, streamId: link.linked_stream_id, versions: await getAllNotes(stream) })
  }
  return { homeName: root?.title ?? null, homeVersions, libraries }
}
