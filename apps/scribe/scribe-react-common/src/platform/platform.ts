/**
 * The platform the app is running on.
 *
 * The web build uses browser storage and has no durable snapshot location.
 * A native shell (e.g. Tauri) installs its own platform at startup, before
 * the app renders, to move storage somewhere the OS will not reclaim.
 */
import type { SnapshotStore } from 'tributary-client'
import { KeyValueStore, LocalStorageKeyValueStore } from './keyValueStore'

export interface Platform {
  name: 'web' | 'tauri'

  /** Storage for drafts, the persisted root seed and the auth session. */
  storage: KeyValueStore

  /**
   * Durable location for database snapshots, or null when the platform has
   * none (the database then lives only in IndexedDB).
   */
  snapshots: SnapshotStore | null

  /**
   * Base URL for links that leave the app (share links, password reset).
   * Routes are appended as a hash: `${appBaseUrl}#/...`.
   */
  appBaseUrl: string

  /**
   * Whether the auth session must be kept in `storage` rather than left to
   * the auth library's default (localStorage).
   */
  authSessionInStorage: boolean
}

function locationBaseUrl(): string {
  return window.location.origin + window.location.pathname
}

export function createWebPlatform(): Platform {
  return {
    name: 'web',
    storage: new LocalStorageKeyValueStore(),
    snapshots: null,
    appBaseUrl: locationBaseUrl(),
    authSessionInStorage: false,
  }
}

let current: Platform | null = null

/** The active platform. Defaults to the web platform. */
export function getPlatform(): Platform {
  if (!current) current = createWebPlatform()
  return current
}

/**
 * Replace the active platform. Must be called before the app reads any
 * storage — in practice, before the App module is imported.
 */
export function setPlatform(platform: Platform): void {
  current = platform
}

/** Restore the default web platform. For tests. */
export function resetPlatform(): void {
  current = null
}
