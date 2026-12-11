import type { StreamSyncState, SyncProgress, SyncState, TributaryConnection } from 'tributary-client'
import { SYNC_PROGRESS_EVENT, SYNC_STATUS_EVENT } from 'tributary-client'
import { indexAll, localMigrations, getLastEditedTime, getLibraryDisplayName, upsertLinkedLibrary, seedLinkedLibrariesCache, getLinkedLibraries, getCachedLinkedLibraries, ensurePluginTable } from 'scribe-data'
import type { SyncLogger } from './syncLoop.js'
import { defaultSyncStatus, type SyncStatus, type SyncStatusState } from './types.js'

/** The application id Scribe opens its streams with. */
export const SCRIBE_APP_ID = 'scribe'
/** Sticky event carrying the latest SyncStatusState to every tab. */
export const SCRIBE_SYNC_STATUS_EVENT = 'scribe.syncStatus'

export interface ScribeSyncCompanionOptions {
  logger?: SyncLogger
}

/**
 * Scribe's half of background sync, for worker mode.
 *
 * The Tributary host fetches and replays libraries on its own and knows
 * nothing about Scribe. This companion does what only Scribe can: after a
 * library advances it runs local migrations, reindexes, discovers linked
 * libraries and caches their metadata, then tells every tab the result as a
 * SyncStatusState.
 *
 * It uses nothing but the TributaryConnection it is given, so it runs
 * unchanged wherever a connection exists — beside the host in the leader's
 * worker today, or across a bridge from a host that cannot load Scribe code.
 * Because it only runs while Scribe does, indexing may trail a host that kept
 * syncing without it; each library is caught up the first time a host reports
 * it.
 *
 * Pass it as the `companion` of serveTributaryWorker().
 *
 * @returns a teardown function.
 */
export function scribeSyncCompanion(
  connection: TributaryConnection,
  options: ScribeSyncCompanionOptions = {},
): () => void {
  const { client } = connection
  const logger = options.logger ?? console
  const perStream: Record<string, SyncStatus> = {}
  let hostStreams: Record<string, StreamSyncState> = {}
  /** Libraries whose derived data is behind what has been replayed. */
  const pending = new Set<string>()
  let working = false
  let stopped = false

  const aggregate = (): SyncStatus => {
    const statuses = Object.values(perStream)
    const allComplete = statuses.length === 0 || statuses.every(s => s.synced)
    return {
      synced: allComplete,
      isSyncing: !allComplete,
      currentIndex: statuses.reduce((sum, s) => sum + s.currentIndex, 0),
      finalIndex: statuses.reduce((sum, s) => sum + s.finalIndex, 0),
      lastSyncedAt: allComplete ? new Date() : null,
      hasError: statuses.some(s => s.hasError),
      lastEdited: null,
      libraryTitle: null,
    }
  }

  const publish = () => {
    if (stopped) return
    const state: SyncStatusState = { perStream: { ...perStream }, aggregated: aggregate() }
    connection.publish(SCRIBE_SYNC_STATUS_EVENT, state, { sticky: true }).catch((err) => {
      logger.error('[sync] failed to publish sync status:', err)
    })
  }

  const applyHostState = (state: SyncState) => {
    hostStreams = state.streams
    for (const [id, s] of Object.entries(state.streams)) {
      perStream[id] = {
        ...defaultSyncStatus,
        ...perStream[id],
        isSyncing: !s.complete,
        currentIndex: s.currentIndex,
        finalIndex: s.finalIndex,
        lastSyncedAt: s.complete && s.lastSyncedAt != null ? new Date(s.lastSyncedAt) : null,
        hasError: s.hasError,
      }
    }
    publish()
  }

  /** Bring everything Scribe derives from one library up to date. */
  const postSync = async (id: string) => {
    const stream = await client.get(SCRIBE_APP_ID, id)
    if (!stream) return
    const complete = hostStreams[id]?.complete ?? false

    await localMigrations(stream.local())
    if (complete) await ensurePluginTable(stream)

    perStream[id] = {
      ...defaultSyncStatus,
      ...perStream[id],
      // Promote to synced once complete. Preserve previous synced state so
      // the UI doesn't flicker back to loading.
      synced: complete || (perStream[id]?.synced ?? false),
    }

    // indexAll works in batches; keep going while it is making headway.
    for (;;) {
      const result = await indexAll(stream.local())
      if (stopped || !result.hasMore || result.indexedCount === 0) break
    }
    if (stopped) return

    const lastEdited = await getLastEditedTime(stream.local())
    const libraryTitle = await getLibraryDisplayName(stream)
    perStream[id] = { ...perStream[id], lastEdited, libraryTitle }

    const homeStreamId = await client.getHomeStream()
    const homeLocal = homeStreamId ? (await client.get(SCRIBE_APP_ID, homeStreamId))?.local() ?? null : null

    if (id === homeStreamId && homeLocal) {
      try {
        await seedLinkedLibrariesCache(stream, homeLocal)
        for (const col of await getLinkedLibraries(stream)) {
          if (!col.linked_stream_key) continue
          try {
            // Tracking the key is all it takes: the host syncs every stream it tracks.
            await client.addWriteKey(SCRIBE_APP_ID, col.linked_stream_key)
            if (col.linked_stream_id && !perStream[col.linked_stream_id]) {
              perStream[col.linked_stream_id] = {
                ...defaultSyncStatus,
                isSyncing: true,
                libraryTitle: col.title || null,
              }
            }
          } catch (err) {
            logger.error(`[sync] Error registering linked library ${col.linked_stream_id}:`, err)
          }
        }
      } catch (err) {
        logger.error('[sync] Error seeding linked libraries cache:', err)
      }
    }

    if (id !== homeStreamId && homeLocal && libraryTitle != null) {
      const status = perStream[id]
      try {
        await upsertLinkedLibrary(homeLocal, {
          stream_id: id,
          title: libraryTitle,
          last_edited: lastEdited,
          sync_current_index: status?.currentIndex ?? 0,
          sync_final_index: status?.finalIndex ?? 0,
          last_synced_at: status?.lastSyncedAt?.toISOString() ?? null,
        })
      } catch (err) {
        logger.error('[sync] Error caching linked library metadata:', err)
      }
    }
  }

  // One library at a time, and never the same one twice at once: replay can
  // outrun indexing, in which case the progress events simply coalesce.
  const drain = async () => {
    if (working) return
    working = true
    try {
      while (pending.size > 0 && !stopped) {
        const id = pending.values().next().value as string
        pending.delete(id)
        try {
          await postSync(id)
        } catch (err) {
          logger.error('Error reindexing library:', err)
        }
        publish()
      }
    } finally {
      working = false
    }
  }

  /** Show what was known last session until the host reports in. */
  const initFromCache = async () => {
    try {
      const homeStreamId = await client.getHomeStream()
      if (!homeStreamId) return
      const homeStream = await client.get(SCRIBE_APP_ID, homeStreamId)
      if (!homeStream) return
      const cached = await getCachedLinkedLibraries(homeStream.local())
      for (const lib of cached) {
        if (perStream[lib.stream_id]) continue
        perStream[lib.stream_id] = {
          synced: lib.last_synced_at != null,
          isSyncing: lib.last_synced_at == null,
          currentIndex: lib.sync_current_index,
          finalIndex: lib.sync_final_index,
          lastSyncedAt: lib.last_synced_at ? new Date(lib.last_synced_at) : null,
          hasError: false,
          lastEdited: lib.last_edited,
          libraryTitle: lib.title,
        }
      }
      if (cached.length > 0) publish()
    } catch (err) {
      logger.error('[sync] Error loading cached sync state:', err)
    }
  }

  const offStatus = connection.on<SyncState>(SYNC_STATUS_EVENT, applyHostState)
  const offProgress = connection.on<SyncProgress>(SYNC_PROGRESS_EVENT, (progress) => {
    if (progress.appId !== SCRIBE_APP_ID) return
    pending.add(progress.streamId)
    void drain()
  })
  void initFromCache()

  return () => {
    stopped = true
    offStatus()
    offProgress()
  }
}
