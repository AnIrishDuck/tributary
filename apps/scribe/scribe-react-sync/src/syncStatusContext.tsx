import React, { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react'
import type { TributaryClientApi, RemoteTributary } from 'tributary-client'
import { SyncStatus, SyncStatusState, defaultSyncStatus } from './types.js'
import { SyncLoop } from './syncLoop.js'
import { SYNC_ATTACH, SYNC_DETACH, SYNC_STATUS_EVENT, SYNC_WAKE, type TabSyncState } from './workerSync.js'

export interface SyncStatusContextType {
  syncStatus: Record<string, SyncStatus>
  globalSyncStatus: SyncStatus
  syncStream: (streamId: string, max?: number) => Promise<void>
  syncAll: (max?: number) => Promise<void>
  isSyncingAny: boolean
  focusedLibraryId: string | null
  setFocusedLibrary: (id: string | null) => void
  /** Trigger an immediate restart of the background sync loop. */
  requestSync: () => void
}

const SyncStatusContext = createContext<SyncStatusContextType | undefined>(undefined)

export const SyncStatusProvider: React.FC<{
  client: TributaryClientApi
  children: ReactNode
  pollInterval?: number
}> = ({ client, children, pollInterval = 1000 }) => {
  const [syncStatus, setSyncStatus] = useState<Record<string, SyncStatus>>({})
  const [globalSyncStatus, setGlobalSyncStatus] = useState<SyncStatus>({
    synced: false,
    isSyncing: true,
    currentIndex: 0,
    finalIndex: 0,
    lastSyncedAt: null,
    hasError: false,
    lastEdited: null,
    libraryTitle: null,
  })
  const [focusedLibraryId, setFocusedLibraryState] = useState<string | null>(null)
  const focusedLibraryRef = useRef<string | null>(null)
  const loopRef = useRef<SyncLoop | null>(null)

  // Keep ref in sync so the async sync loop can read the latest value.
  // Children may call setFocusedLibrary before the sync loop useEffect runs,
  // so this ref ensures the first sync iteration sees the correct focus.
  useEffect(() => {
    focusedLibraryRef.current = focusedLibraryId
    if (loopRef.current) {
      loopRef.current.setFocusedLibrary(focusedLibraryId)
    }
  }, [focusedLibraryId])

  // Start the sync loop
  useEffect(() => {
    const loop = new SyncLoop({
      client,
      pollInterval,
      getFocusedLibrary: () => focusedLibraryRef.current,
      onStatusChange: (state: SyncStatusState) => {
        setSyncStatus(state.perStream)
        setGlobalSyncStatus(prev => ({
          ...state.aggregated,
          // Preserve lastSyncedAt from previous state when not complete
          lastSyncedAt: state.aggregated.synced ? new Date() : prev.lastSyncedAt,
        }))
      },
    })
    loopRef.current = loop

    // Wire up visibility change handler
    const onVisibilityChange = () => {
      if (!document.hidden) {
        loop.wakeUp()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    loop.start()

    return () => {
      loop.stop()
      loopRef.current = null
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [client, pollInterval])

  const setFocusedLibrary = useCallback((id: string | null) => {
    setFocusedLibraryState(id)
    // Update ref immediately so the sync loop sees it on next iteration
    focusedLibraryRef.current = id
    if (loopRef.current) {
      loopRef.current.setFocusedLibrary(id)
    }
  }, [])

  // Manual sync functions
  const syncStream = useCallback(async (streamId: string, max: number = 10) => {
    const stream = await client.get('scribe', streamId)
    if (stream) {
      await stream.sync(max)
    }
  }, [client])

  const syncAll = useCallback(async (max: number = 10) => {
    await client.sync(max)
  }, [client])

  const isSyncingAny = Object.values(syncStatus).some(status => status.isSyncing)

  const requestSync = useCallback(() => {
    if (loopRef.current) {
      loopRef.current.wakeUp()
    }
  }, [])

  const value: SyncStatusContextType = {
    syncStatus,
    globalSyncStatus,
    syncStream,
    syncAll,
    isSyncingAny,
    focusedLibraryId,
    setFocusedLibrary,
    requestSync,
  }

  return (
    <SyncStatusContext.Provider value={value}>
      {children}
    </SyncStatusContext.Provider>
  )
}

/**
 * SyncStatusProvider for worker mode.
 *
 * The sync loop runs in the Tributary worker (see hostSyncLoop), shared by all
 * tabs. This provider only reports this tab's visibility and focused library
 * to the worker and renders the status events it sends back.
 */
export const WorkerSyncStatusProvider: React.FC<{
  client: TributaryClientApi
  remote: RemoteTributary
  children: ReactNode
}> = ({ client, remote, children }) => {
  const [syncStatus, setSyncStatus] = useState<Record<string, SyncStatus>>({})
  const [globalSyncStatus, setGlobalSyncStatus] = useState<SyncStatus>({ ...defaultSyncStatus, isSyncing: true })
  const [focusedLibraryId, setFocusedLibraryState] = useState<string | null>(null)
  const focusedLibraryRef = useRef<string | null>(null)

  const reportTabState = useCallback(() => {
    const state: TabSyncState = {
      hidden: typeof document !== 'undefined' ? document.hidden : false,
      focusedLibraryId: focusedLibraryRef.current,
    }
    remote.call(SYNC_ATTACH, state).catch((err) => {
      console.error('[sync] failed to report tab state to worker:', err)
    })
  }, [remote])

  useEffect(() => {
    const offStatus = remote.on<SyncStatusState>(SYNC_STATUS_EVENT, (state) => {
      setSyncStatus(state.perStream)
      setGlobalSyncStatus(prev => ({
        ...state.aggregated,
        // Preserve lastSyncedAt from previous state when not complete
        lastSyncedAt: state.aggregated.synced ? new Date() : prev.lastSyncedAt,
      }))
    })
    // A newly elected leader starts with no knowledge of its tabs, so
    // re-attach whenever leadership changes (this also fires once on mount).
    const offLeader = remote.onLeaderChange(() => reportTabState())
    if (!remote.leader) reportTabState()
    document.addEventListener('visibilitychange', reportTabState)

    return () => {
      offStatus()
      offLeader()
      document.removeEventListener('visibilitychange', reportTabState)
      remote.call(SYNC_DETACH).catch(() => {})
    }
  }, [remote, reportTabState])

  const setFocusedLibrary = useCallback((id: string | null) => {
    setFocusedLibraryState(id)
    if (focusedLibraryRef.current === id) return
    focusedLibraryRef.current = id
    reportTabState()
  }, [reportTabState])

  const syncStream = useCallback(async (streamId: string, max: number = 10) => {
    const stream = await client.get('scribe', streamId)
    if (stream) {
      await stream.sync(max)
    }
  }, [client])

  const syncAll = useCallback(async (max: number = 10) => {
    await client.sync(max)
  }, [client])

  const requestSync = useCallback(() => {
    remote.call(SYNC_WAKE).catch(() => {})
  }, [remote])

  const value: SyncStatusContextType = {
    syncStatus,
    globalSyncStatus,
    syncStream,
    syncAll,
    isSyncingAny: Object.values(syncStatus).some(status => status.isSyncing),
    focusedLibraryId,
    setFocusedLibrary,
    requestSync,
  }

  return (
    <SyncStatusContext.Provider value={value}>
      {children}
    </SyncStatusContext.Provider>
  )
}

export const useSyncStatus = () => {
  const context = useContext(SyncStatusContext)
  if (!context) {
    throw new Error('useSyncStatus must be used within a SyncStatusProvider')
  }
  return context
}

/** Like useSyncStatus but returns a default value when no provider is present */
export const useSyncStatusOptional = (): SyncStatusContextType | null => {
  return useContext(SyncStatusContext) ?? null
}

// Helper function to check if a library is synced
export const useIsLibrarySynced = (streamId: string): boolean => {
  const { syncStatus } = useSyncStatus()
  return syncStatus[streamId]?.synced ?? false
}
