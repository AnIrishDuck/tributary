/**
 * App-side draft storage layer.
 *
 * All core draft logic lives in scribe-data. This module provides:
 * 1. A DraftStore backed by the platform's storage (localStorage on the web)
 * 2. Convenience re-exports that bind every function to that store so that
 *    callers in scribe-react don't need to pass the store around.
 */
import {
  saveDraft as _saveDraft,
  getDraft as _getDraft,
  deleteDraft as _deleteDraft,
  getDraftForNote as _getDraftForNote,
  getDraftsForPrefix as _getDraftsForPrefix,
  getDraftSummariesForCollection as _getDraftSummariesForCollection,
  getBlockUuidsWithDrafts as _getBlockUuidsWithDrafts,
  deleteAllDraftsForPrefix as _deleteAllDraftsForPrefix,
  type DraftStore,
  type Draft,
  type DraftSummary,
} from 'scribe-data'
import { getPlatform } from 'scribe-react-common/src/platform'

// Re-export types so existing imports keep working.
export type { Draft, DraftSummary, DraftStore }

// ---------------------------------------------------------------------------
// Platform storage adapter
// ---------------------------------------------------------------------------

/**
 * Delegates to the active platform's storage on every call, so a platform
 * installed at startup (e.g. the native shell's durable storage) is picked up
 * regardless of when this module was first imported.
 */
const store: DraftStore = {
  getItem: (key) => getPlatform().storage.getItem(key),
  setItem: (key, value) => getPlatform().storage.setItem(key, value),
  removeItem: (key) => getPlatform().storage.removeItem(key),
  keys: () => getPlatform().storage.keys(),
}

// ---------------------------------------------------------------------------
// Bound convenience functions (same signatures as the old module)
// ---------------------------------------------------------------------------

export function saveDraft(draft: Draft): void {
  _saveDraft(store, draft)
}

export function getDraft(prefix: string, draftId: string): Draft | null {
  return _getDraft(store, prefix, draftId)
}

export function deleteDraft(prefix: string, draftId: string): void {
  _deleteDraft(store, prefix, draftId)
}

export function getDraftForNote(prefix: string, blockUuid: string): Draft | null {
  return _getDraftForNote(store, prefix, blockUuid)
}

export function getDraftsForPrefix(prefix: string): Draft[] {
  return _getDraftsForPrefix(store, prefix)
}

export function getDraftSummariesForCollection(
  prefix: string,
  collectionId: string | null
): DraftSummary[] {
  return _getDraftSummariesForCollection(store, prefix, collectionId)
}

export function getBlockUuidsWithDrafts(prefix: string): Set<string> {
  return _getBlockUuidsWithDrafts(store, prefix)
}

export function deleteAllDraftsForPrefix(prefix: string): void {
  _deleteAllDraftsForPrefix(store, prefix)
}
