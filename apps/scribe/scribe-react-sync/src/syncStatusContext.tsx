import React, { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react'
import type { TributaryClientApi, TributaryConnection } from 'tributary-client'
import { SyncStatus, SyncStatusState, defaultSyncStatus } from './types.js'
import { SyncLoop } from './syncLoop.js'
import { SCRIBE_APP_ID, SCRIBE_SYNC_STATUS_EVENT } from './workerSync.js'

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
 * Background sync runs in the Tributary host and Scribe's indexing in its
 * companion (see scribeSyncCompanion), both shared by all tabs. This provider
 * only tells the host about this tab — whether it is visible and which
 * library it is showing — and renders the status the companion publishes.
 */
export const WorkerSyncStatusProvider: React.FC<{
  client: TributaryClientApi
  /** The tab's connection to the worker, from connectTributaryWorker(). */
  remote: TributaryConnection
  children: ReactNode
}> = ({ client, remote, children }) => {
  const [syncStatus, setSyncStatus] = useState<Record<string, SyncStatus>>({})
  const [globalSyncStatus, setGlobalSyncStatus] = useState<SyncStatus>({ ...defaultSyncStatus, isSyncing: true })
  const [focusedLibraryId, setFocusedLibraryState] = useState<string | null>(null)
  const focusedLibraryRef = useRef<string | null>(null)

  const reportTabState = useCallback(() => {
    remote.sync.attach({
      appId: SCRIBE_APP_ID,
      hidden: typeof document !== 'undefined' ? document.hidden : false,
      focus: focusedLibraryRef.current,
    }).catch((err) => {
      console.error('[sync] failed to report tab state to worker:', err)
    })
  }, [remote])

  useEffect(() => {
    const offStatus = remote.on<SyncStatusState>(SCRIBE_SYNC_STATUS_EVENT, (state) => {
      setSyncStatus(state.perStream)
      setGlobalSyncStatus(prev => ({
        ...state.aggregated,
        // Preserve lastSyncedAt from previous state when not complete
        lastSyncedAt: state.aggregated.synced ? new Date() : prev.lastSyncedAt,
      }))
    })
    // The connection repeats this to a new leader by itself if the worker
    // that owns the database changes.
    reportTabState()
    document.addEventListener('visibilitychange', reportTabState)

    return () => {
      offStatus()
      document.removeEventListener('visibilitychange', reportTabState)
      remote.sync.detach().catch(() => {})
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
    remote.sync.wake().catch(() => {})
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
