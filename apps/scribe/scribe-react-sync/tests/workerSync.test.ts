// Scribe's companion beside an application-agnostic Tributary host: the host
// syncs, the companion indexes and reports, tabs only attach and listen.
// Uses real PGlite + FakeServer with in-memory ports/locks/channels.
import { describe, it, expect, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { TributaryClient, FakeServer, FakeWorkerEnvironment, type FakeTab, type SyncAttachState } from 'tributary-client'
import { syncedMigrations, localMigrations, createNote } from 'scribe-data'
import nacl from 'tweetnacl'
import { scribeSyncCompanion, SCRIBE_APP_ID, SCRIBE_SYNC_STATUS_EVENT } from '../src/workerSync'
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

describe('scribeSyncCompanion', () => {
  let tabs: FakeTab[] = []
  let companions = 0

  function origin(server: FakeServer) {
    const env = new FakeWorkerEnvironment()
    return function openTab() {
      const tab = env.spawn({ name: 'db', config: null }, () => ({
        db: new PGlite('memory://'),
        server,
        sync: { activeDelay: 5, idleDelay: 20, hiddenDelay: 3_600_000, errorDelay: 20 },
      }), {
        companion: (connection) => {
          companions++
          return scribeSyncCompanion(connection, { logger: quiet })
        },
      })
      tabs.push(tab)
      const states: SyncStatusState[] = []
      tab.remote.on<SyncStatusState>(SCRIBE_SYNC_STATUS_EVENT, s => states.push(s))
      return {
        ...tab,
        states,
        latest: (streamId: string) => states[states.length - 1]?.perStream[streamId],
        attach: (state: Partial<SyncAttachState> = {}) =>
          tab.remote.sync.attach({ appId: SCRIBE_APP_ID, hidden: false, focus: null, ...state }),
      }
    }
  }

  afterEach(() => {
    for (const tab of tabs) tab.kill()
    tabs = []
    companions = 0
  })

  it('indexes what the host syncs and reports Scribe status to the tab', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    for (let i = 0; i < 5; i++) await writer.writeNote()

    const tab = origin(server)()
    await tab.remote.client.addWriteKey('scribe', writer.secretKey)
    await tab.attach()

    await waitFor(() => tab.latest(writer.streamId)?.synced === true
      && tab.latest(writer.streamId)?.lastEdited != null, 'library to sync and index')

    const status = tab.latest(writer.streamId)!
    expect(status.currentIndex).toBe(status.finalIndex)
    expect(status.isSyncing).toBe(false)
    expect(status.lastSyncedAt).toBeInstanceOf(Date)
    expect(status.hasError).toBe(false)
    expect(tab.states[tab.states.length - 1].aggregated.synced).toBe(true)

    // The data arrived without the tab ever calling sync()…
    const stream = (await tab.remote.client.get('scribe', writer.streamId))!
    const notes = await stream.query(`SELECT slug FROM block WHERE block_type = 'note' ORDER BY slug`)
    expect(notes.rows.length).toBe(5)
    // …and was indexed without the tab doing that either.
    const local = stream.local()
    let found = 0
    for (let i = 0; i < 200 && found !== 5; i++) {
      const { rows } = await local.query(`SELECT count(*)::int AS c FROM ${local.getFullTable('indexed_block')}`)
      found = (rows[0] as { c: number }).c
      if (found !== 5) await pause(10)
    }
    expect(found).toBe(5)

    // …and keeps arriving.
    await writer.writeNote()
    await tab.remote.sync.wake()
    await waitFor(() => tab.latest(writer.streamId)!.finalIndex > status.finalIndex
      && tab.latest(writer.streamId)!.isSyncing === false, 'the new note to sync')
  })

  it('does not call a library synced before its data has been replayed', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    for (let i = 0; i < 30; i++) await writer.writeNote()

    const tab = origin(server)()
    await tab.remote.client.addWriteKey('scribe', writer.secretKey)
    await tab.attach()
    await waitFor(() => tab.latest(writer.streamId)?.synced === true, 'library to sync')

    // Replayed in batches: every status seen before completion said "not yet".
    const seen = tab.states.map(s => s.perStream[writer.streamId]).filter(Boolean)
    const partial = seen.filter(s => s.currentIndex < s.finalIndex)
    expect(partial.length).toBeGreaterThan(0)
    expect(partial.every(s => !s.synced && s.isSyncing)).toBe(true)
    expect(tab.states.filter(s => s.perStream[writer.streamId] && !s.perStream[writer.streamId].synced)
      .every(s => !s.aggregated.synced)).toBe(true)
  })

  it('runs once for all tabs and brings late tabs up to date', async () => {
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
    expect(companions).toBe(1)

    const before = a.latest(writer.streamId)!.finalIndex
    await writer.writeNote()
    await b.remote.sync.wake()
    await waitFor(() => a.latest(writer.streamId)!.finalIndex > before, 'tab a to hear about the new note')
    await waitFor(() => b.latest(writer.streamId)!.finalIndex > before, 'tab b to hear about the new note')
  })

  it('moves with the leader: a surviving tab keeps getting status without re-attaching', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    const openTab = origin(server)

    const a = openTab()
    const b = openTab()
    await a.remote.client.addWriteKey('scribe', writer.secretKey)
    await b.attach()
    await waitFor(() => b.latest(writer.streamId)?.synced === true, 'initial sync')

    a.kill()
    await waitFor(() => b.remote.leader!.self, 'tab b to become leader')
    // The new leader opened a fresh (in-memory) database; it needs the key again.
    await b.remote.client.addWriteKey('scribe', writer.secretKey)
    await writer.writeNote()

    const seen = b.states.length
    await waitFor(() => b.states.length > seen && b.latest(writer.streamId)?.synced === true
      && b.latest(writer.streamId)!.isSyncing === false, 'sync under the new leader')
    expect(companions).toBe(2)
    const stream = (await b.remote.client.get('scribe', writer.streamId))!
    expect((await stream.query(`SELECT slug FROM block WHERE block_type = 'note'`)).rows.length).toBe(1)
  })

  it('reports nothing new once the last tab detaches', async () => {
    const server = new FakeServer()
    const writer = await createWriter(server)
    const tab = origin(server)()
    await tab.remote.client.addWriteKey('scribe', writer.secretKey)
    await tab.attach()
    await waitFor(() => tab.latest(writer.streamId)?.synced === true, 'library to sync')

    await tab.remote.sync.detach()
    await pause(100) // let any in-flight pass finish
    const settled = tab.latest(writer.streamId)!.finalIndex
    await writer.writeNote()
    await pause(300)

    expect(tab.latest(writer.streamId)!.finalIndex).toBe(settled)
  })

  it('brings the library the tab opened on up to date first, then the rest', async () => {
    const server = new FakeServer()
    const first = await createWriter(server)
    const second = await createWriter(server)
    for (let i = 0; i < 30; i++) await second.writeNote()

    const tab = origin(server)()
    await tab.remote.client.addWriteKey('scribe', first.secretKey)
    await tab.remote.client.addWriteKey('scribe', second.secretKey)
    // Focused before anything has synced, as when a note is opened by URL.
    await tab.attach({ focus: second.streamId })

    await waitFor(() => tab.latest(first.streamId)?.synced === true
      && tab.latest(second.streamId)?.synced === true, 'both libraries to sync')

    // The other library was not touched until the focused one had been replayed.
    const firstSeen = tab.states.findIndex(s => s.perStream[first.streamId] !== undefined)
    const focusedThen = tab.states[firstSeen].perStream[second.streamId]
    expect(focusedThen.currentIndex).toBe(focusedThen.finalIndex)
    expect(focusedThen.finalIndex).toBeGreaterThan(30)
  })

  it('ignores progress for another application\'s streams', async () => {
    const server = new FakeServer()
    const other = new TributaryClient({ server, db: new PGlite('memory://') })
    const keyPair = nacl.sign.keyPair()
    const foreign = await other.addWriteKey('other', keyPair.secretKey)
    await foreign.exec('CREATE TABLE thing (id int)')

    const errors: unknown[][] = []
    const env = new FakeWorkerEnvironment()
    const tab = env.spawn({ name: 'db', config: null }, () => ({
      db: new PGlite('memory://'), server, sync: { activeDelay: 5, idleDelay: 20 },
    }), {
      companion: (connection) => scribeSyncCompanion(connection, { logger: { error: (...args) => errors.push(args) } }),
    })
    tabs.push(tab)
    await tab.remote.client.addWriteKey('other', keyPair.secretKey)
    let complete = false
    tab.remote.on<{ streams: Record<string, { complete: boolean }> }>('sync.status', s => {
      complete = !!s.streams[foreign.getId()]?.complete
    })
    await tab.remote.sync.attach({ appId: 'other' })
    await waitFor(() => complete, 'the foreign stream to sync')
    await pause(50)

    // Scribe never tried to migrate or index a stream that is not its own.
    expect(errors).toEqual([])
    const local = (await tab.remote.client.get('other', foreign.getId()))!.local()
    const tables = await local.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1`, [local.getSchemaName()])
    expect(tables.rows).toEqual([{ table_name: 'thing' }])
  })
})
