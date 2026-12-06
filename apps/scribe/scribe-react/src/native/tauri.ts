/**
 * Platform implementation for the Tauri native shell.
 *
 * Moves everything the app must not lose out of the webview's own storage
 * (which the OS may reclaim) and into the app's data directory:
 *   - key-value storage (drafts, root seed, auth session) → a JSON file
 *     managed by the store plugin
 *   - database snapshots → files written through the fs plugin
 *
 * Only imported when running inside Tauri (see main.tsx).
 */
import {
  BaseDirectory,
  exists,
  mkdir,
  readFile,
  remove,
  rename,
  writeFile,
} from '@tauri-apps/plugin-fs'
import { load } from '@tauri-apps/plugin-store'
import {
  AsyncKeyValueBackend,
  CachedKeyValueStore,
  setPlatform,
} from 'scribe-react-common/src/platform'
import { CONFIG } from '../config'
import { FileSnapshotStore, NativeFiles } from './fileSnapshotStore'

const baseDir = BaseDirectory.AppData

const STORAGE_FILE = 'scribe-storage.json'
const SNAPSHOT_DIR = 'snapshots'

const appDataFiles: NativeFiles = {
  readFile: (path) => readFile(path, { baseDir }),
  writeFile: (path, data) => writeFile(path, data, { baseDir }),
  rename: (from, to) => rename(from, to, { oldPathBaseDir: baseDir, newPathBaseDir: baseDir }),
  remove: (path) => remove(path, { baseDir }),
  exists: (path) => exists(path, { baseDir }),
  mkdir: (path) => mkdir(path, { baseDir, recursive: true }),
}

export async function installTauriPlatform(): Promise<void> {
  // The store plugin debounces writes to disk (autoSave, in milliseconds).
  const file = await load(STORAGE_FILE, { autoSave: 100 })

  const backend: AsyncKeyValueBackend = {
    entries: async () =>
      (await file.entries<unknown>()).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      ),
    set: (key, value) => file.set(key, value),
    delete: async (key) => {
      await file.delete(key)
    },
  }

  const storage = await CachedKeyValueStore.open(backend, (err) =>
    console.error('[tauri] failed to persist storage write:', err)
  )

  // Being hidden is the last reliable moment before a mobile OS may kill the
  // app, so write out anything still waiting on the debounce.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return
    storage
      .flush()
      .then(() => file.save())
      .catch((err) => console.error('[tauri] failed to save storage on hide:', err))
  })

  if (!CONFIG.PUBLIC_APP_URL) {
    console.warn(
      '[tauri] VITE_PUBLIC_APP_URL is not set — share and password reset links ' +
        'will point at the app itself and will not open for other people'
    )
  }

  setPlatform({
    name: 'tauri',
    storage,
    snapshots: new FileSnapshotStore(appDataFiles, SNAPSHOT_DIR),
    appBaseUrl: CONFIG.PUBLIC_APP_URL ?? window.location.origin + window.location.pathname,
    authSessionInStorage: true,
  })
}
