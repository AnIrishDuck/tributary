// The sync loop hosted inside the Tributary worker: tabs only attach and
// listen. Uses real PGlite + FakeServer with in-memory ports/locks/channels.
import { describe, it, expect, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { TributaryClient, FakeServer, FakeWorkerEnvironment, type FakeTab } from 'tributary-client'
import { syncedMigrations, localMigrations, createNote } from 'scribe-data'
import nacl from 'tweetnacl'
import { hostSyncLoop, SYNC_ATTACH, SYNC_DETACH, SYNC_STATUS_EVENT, SYNC_WAKE, type TabSyncState } from '../src/workerSync'
import type { SyncStatusState } from '../src/types'

const quiet = { error: () => {} }

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`timed out waiting for ${what}`)
}

const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Another device that owns a library and writes notes to it. */
async function createWriter(server: FakeServer) {
  const client = new TributaryClient({ server, db: new PGlite('memory://') })
  const keyPair = nacl.sign.keyPair()
  const stream = await client.addWriteKey('scribe', keyPair.secretKey)
  await syncedMigrations(stream)
  await localMigrations(stream.local())
  let n = 0
  return {
    secretKey: keyPair.secretKey,
    streamId: stream.getId(),
    async writeNote() {
      n++
      await createNote(stream, {
        block_type: 'note', body: `body ${n}`, slug: `note-${n}`, collection_id: null, inserter: 'test',
      })
    },
  }
}

describe('hostSyncLoop', () => {
  let tabs: FakeTab[] = []

  function origin(server: FakeServer, pollInterval = 20) {
    const env = new FakeWorkerEnvironment()
    return function openTab() {
      const tab = env.spawn({ name: 'db', config: null }, () => ({
        db: new PGlite('memory://'),
        server,
        setup: (ctx) => hostSyncLoop(ctx, { pollInterval, logger: quiet }),
      }))
      tabs.push(tab)
      const states: SyncStatusState[] = []
      tab.remote.on<SyncStatusState>(SYNC_STATUS_EVENT, s => states.push(s))
      return {
        ...tab,
        states,
        latest: (streamId: string) => states[states.length - 1]?.perStream[streamId],
        attach: (state: Partial<TabSyncState> = {}) =>
          tab.remote.call(SYNC_ATTACH, { hidden: false, focusedLibraryId: null, ...state }),
      }
    }
  }

  afterEach(() => {
    for (const tab of tabs) tab.kill()
    tabs = []
  })

  it('syncs and reindexes in the worker and reports status to the tab', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    for (let i = 0; i < 5; i++) await writer.writeNote()

    const tab = origin(server)()
    await tab.remote.client.addWriteKey('scribe', writer.secretKey)
    await tab.attach()

    await waitFor(() => tab.latest(writer.streamId)?.synced === true, 'library to sync')

    const status = tab.latest(writer.streamId)!
    expect(status.currentIndex).toBe(status.finalIndex)
    expect(status.isSyncing).toBe(false)
    expect(status.lastSyncedAt).toBeInstanceOf(Date)
    expect(status.lastEdited).not.toBeNull()
    expect(tab.states[tab.states.length - 1].aggregated.synced).toBe(true)

    // The data arrived without the tab ever calling sync().
    const stream = (await tab.remote.client.get('scribe', writer.streamId))!
    const notes = await stream.query(`SELECT slug FROM block WHERE block_type = 'note' ORDER BY slug`)
    expect(notes.rows.length).toBe(5)

    // …and keeps arriving.
    await writer.writeNote()
    await tab.remote.call(SYNC_WAKE)
    await waitFor(() => tab.latest(writer.streamId)!.finalIndex > status.finalIndex
      && tab.latest(writer.streamId)!.isSyncing === false, 'the new note to sync')
  })

  it('runs one loop for all tabs and brings late tabs up to date', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    const openTab = origin(server)

    const a = openTab()
    await a.remote.client.addWriteKey('scribe', writer.secretKey)
    await a.attach()
    await waitFor(() => a.latest(writer.streamId)?.synced === true, 'tab a to see sync')

    const b = openTab()
    await waitFor(() => b.latest(writer.streamId)?.synced === true, 'tab b to receive the remembered status')
    await b.attach()

    await writer.writeNote()
    await b.remote.call(SYNC_WAKE)
    const before = a.latest(writer.streamId)!.finalIndex
    await waitFor(() => a.latest(writer.streamId)!.finalIndex > before, 'tab a to hear about the new note')
    await waitFor(() => b.latest(writer.streamId)!.finalIndex > before, 'tab b to hear about the new note')
  })

  it('keeps syncing after the leader tab closes, once a surviving tab re-attaches', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    const openTab = origin(server)

    const a = openTab()
    const b = openTab()
    await a.remote.client.addWriteKey('scribe', writer.secretKey)
    await a.attach()
    // What WorkerSyncStatusProvider does: (re)attach whenever leadership changes.
    b.remote.onLeaderChange(() => { void b.attach().catch(() => {}) })
    await waitFor(() => b.latest(writer.streamId)?.synced === true, 'initial sync')

    a.kill()
    await waitFor(() => b.remote.leader!.self, 'tab b to become leader')
    // The new leader opened a fresh (in-memory) database; it needs the key again.
    await b.remote.client.addWriteKey('scribe', writer.secretKey)
    await writer.writeNote()
    await b.remote.call(SYNC_WAKE)

    const seen = b.states.length
    await waitFor(() => b.states.length > seen && b.latest(writer.streamId)?.synced === true
      && b.latest(writer.streamId)!.isSyncing === false, 'sync under the new leader')
    const stream = (await b.remote.client.get('scribe', writer.streamId))!
    expect((await stream.query(`SELECT slug FROM block WHERE block_type = 'note'`)).rows.length).toBe(1)
  })

  it('stops when the last tab detaches', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    const tab = origin(server)()
    await tab.remote.client.addWriteKey('scribe', writer.secretKey)
    await tab.attach()
    await waitFor(() => tab.latest(writer.streamId)?.synced === true, 'library to sync')

    await tab.remote.call(SYNC_DETACH)
    await pause(100) // let any in-flight iteration finish
    const settled = tab.latest(writer.streamId)!.finalIndex
    await writer.writeNote()
    await pause(500)

    expect(tab.latest(writer.streamId)!.finalIndex).toBe(settled)
  })

  it('polls slowly while every tab is hidden and wakes when one becomes visible', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    const tab = origin(server, 100)() // hidden poll interval = 100ms × 30
    await tab.remote.client.addWriteKey('scribe', writer.secretKey)
    await tab.attach()
    await waitFor(() => tab.latest(writer.streamId)?.synced === true
      && tab.latest(writer.streamId)!.isSyncing === false, 'initial sync')

    await tab.attach({ hidden: true })
    const settled = tab.latest(writer.streamId)!.finalIndex
    await writer.writeNote()
    // Long enough to cover the iteration that was already scheduled while
    // visible: it must notice the tab is hidden and back off instead of syncing.
    await pause(2000)
    expect(tab.latest(writer.streamId)!.finalIndex).toBe(settled)

    await tab.attach({ hidden: false })
    await waitFor(() => tab.latest(writer.streamId)!.finalIndex > settled, 'sync after becoming visible', 2000)
  })

  it('focuses on the library the visible tab is viewing', async () => {
    const server = new FakeServer()
    const first = await createWriter(server)
    const second = await createWriter(server)
    for (let i = 0; i < 3; i++) await second.writeNote()

    const tab = origin(server)()
    await tab.remote.client.addWriteKey('scribe', first.secretKey)
    await tab.remote.client.addWriteKey('scribe', second.secretKey)
    await tab.attach({ focusedLibraryId: second.streamId })

    await waitFor(() => tab.latest(second.streamId)?.synced === true, 'focused library to sync')
    // With focus set, the loop never round-robins onto the other library.
    expect(tab.latest(first.streamId)).toBeUndefined()

    await tab.attach({ focusedLibraryId: null })
    await waitFor(() => tab.latest(first.streamId)?.synced === true, 'other library to sync once focus is cleared')
  })
})
