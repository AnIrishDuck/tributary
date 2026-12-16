import { ArrowPathIcon } from '@heroicons/react/24/outline'
import type { UpgradeState } from '../db/upgrade'

/**
 * Shown instead of the app once this tab can no longer use the local
 * database because a newer version of Scribe is using it.
 *
 * Deliberately offers no way to clear local data: the database is fine, it
 * just belongs to newer code, and may hold changes not yet synced.
 */
export function UpgradeScreen({ state, onReload }: { state: UpgradeState; onReload: () => void }) {
  const reloading = state.kind === 'reloading'
  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4">
      <div className="max-w-lg w-full">
        <div className="card p-8 text-center">
          <div className="mx-auto w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mb-6">
            <ArrowPathIcon className={`w-8 h-8 text-blue-600${reloading ? ' animate-spin' : ''}`} />
          </div>
          {reloading ? (
            <>
              <h1 className="text-2xl font-bold text-gray-900 mb-3">Updating Scribe…</h1>
              <p className="text-gray-700">
                A newer version of Scribe is using your data on this device. Loading it now.
              </p>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-bold text-gray-900 mb-3">Scribe needs to update</h1>
              <p className="text-gray-700 mb-3">
                Your data on this device was opened by a newer version of Scribe, and this page
                could not load that version.
              </p>
              <p className="text-gray-700 mb-6">
                Your data is safe. Check your connection and reload. If this keeps happening,
                close every Scribe tab and open Scribe again.
              </p>
              <button
                onClick={onReload}
                className="inline-flex items-center justify-center px-6 py-3 border border-transparent text-base font-medium rounded-lg shadow-sm text-white bg-blue-600 hover:bg-blue-700 transition-colors"
              >
                Reload
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
