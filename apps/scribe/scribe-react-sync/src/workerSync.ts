import type { HostContext } from 'tributary-client'
import { SyncLoop, type SyncLogger } from './syncLoop.js'
import type { SyncStatusState } from './types.js'

/** Event carrying the latest SyncStatusState to every tab. */
export const SYNC_STATUS_EVENT = 'sync.status'
/** RPC: a tab reports (or updates) its visibility and focused library. */
export const SYNC_ATTACH = 'sync.attach'
/** RPC: a tab no longer wants background sync (e.g. logged out). */
export const SYNC_DETACH = 'sync.detach'
/** RPC: run a sync iteration now. */
export const SYNC_WAKE = 'sync.wake'

/** What each tab tells the worker about itself. */
export interface TabSyncState {
  hidden: boolean
  focusedLibraryId: string | null
}

export interface HostSyncOptions {
  pollInterval?: number
  logger?: SyncLogger
}

/**
 * Run the background sync loop inside the Tributary worker.
 *
 * Call from the worker's `setup` hook. One loop serves every open tab: it
 * fetches, decrypts, replays and reindexes next to the database, and tabs only
 * receive SyncStatusState events. The loop runs while at least one tab is
 * attached; it treats the app as hidden only when every attached tab is, and
 * focuses on the library the most recently active visible tab is viewing.
 *
 * @returns a teardown function that stops the loop.
 */
export function hostSyncLoop(ctx: HostContext, options: HostSyncOptions = {}): () => void {
  const tabs = new Map<string, TabSyncState & { touched: number }>()
  let clock = 0
  let loop: SyncLoop | null = null

  const allHidden = () => tabs.size > 0 && [...tabs.values()].every(t => t.hidden)

  const focused = (): string | null => {
    let best: (TabSyncState & { touched: number }) | null = null
    for (const tab of tabs.values()) {
      if (tab.hidden) continue
      if (!best || tab.touched > best.touched) best = tab
    }
    return best?.focusedLibraryId ?? null
  }

  const stop = () => {
    loop?.stop()
    loop = null
  }

  const detach = (clientId: string) => {
    tabs.delete(clientId)
    if (tabs.size === 0) stop()
  }

  ctx.handle(SYNC_ATTACH, (clientId, state: TabSyncState) => {
    const previous = tabs.get(clientId)
    tabs.set(clientId, { ...state, touched: ++clock })
    if (!loop) {
      loop = new SyncLoop({
        client: ctx.client,
        pollInterval: options.pollInterval ?? 1000,
        isHidden: allHidden,
        getFocusedLibrary: focused,
        logger: options.logger,
        onStatusChange: (state: SyncStatusState) => ctx.emit(SYNC_STATUS_EVENT, state, { sticky: true }),
      })
      void loop.start()
      return
    }
    const becameVisible = previous?.hidden !== false && !state.hidden
    const focusChanged = previous?.focusedLibraryId !== state.focusedLibraryId
    if (becameVisible || focusChanged) loop.wakeUp()
  })
  ctx.handle(SYNC_DETACH, (clientId) => detach(clientId))
  ctx.handle(SYNC_WAKE, () => loop?.wakeUp())
  ctx.onClientGone(detach)

  return stop
}
