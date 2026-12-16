// Builds a "future release" of scribe-react for the upgrade tests.
//
// It is the real app, built from the same sources with the same config, plus
// what a later release would plausibly add:
//
//   - a local migration (a new table in every library's local schema),
//   - a synced migration (a new nullable column on `collection`), and
//   - a marker on <html> so a test can tell which build a tab is running.
//
// Both the page bundle and the Tributary worker bundle get the migrations, so
// a future tab, a future worker, or both can meet a current one on the same
// database. See tests/upgrade.spec.ts.
//
// Used by scripts/stack.mjs with scribe-react as the working directory.
import { defineConfig, mergeConfig, type Plugin, type UserConfig } from 'vite'
import base from '../../scribe-react/vite.config'

export const FUTURE_LOCAL_MIGRATION = '9001_e2e_future_local'
export const FUTURE_SYNCED_MIGRATION = '9001_e2e_future_synced'

const FUTURE_MIGRATIONS = `
;localMigrationList.push({
  name: '${FUTURE_LOCAL_MIGRATION}',
  up: async (db) => {
    await db.exec('CREATE TABLE IF NOT EXISTS e2e_future_local (id TEXT NOT NULL PRIMARY KEY)')
  },
  down: async (db) => {
    await db.exec('DROP TABLE IF EXISTS e2e_future_local')
  },
});
syncedMigrationList.push({
  name: '${FUTURE_SYNCED_MIGRATION}',
  up: async (db) => {
    await db.exec('ALTER TABLE collection ADD COLUMN IF NOT EXISTS e2e_future TEXT')
  },
  down: async (db) => {
    await db.exec('ALTER TABLE collection DROP COLUMN IF EXISTS e2e_future')
  },
});
`

/** Appends the future migrations to scribe-data's migration lists. */
function futureMigrations(): Plugin {
  let applied = false
  return {
    name: 'e2e-future-migrations',
    transform(code, id) {
      if (!/scribe-data\/(dist|src)\/migrations\.[jt]s$/.test(id.split('?')[0])) return null
      if (!code.includes('localMigrationList') || !code.includes('syncedMigrationList')) {
        this.error('scribe-data migrations no longer export the lists the future build extends')
      }
      applied = true
      return { code: code + FUTURE_MIGRATIONS, map: null }
    },
    buildEnd() {
      // Fail loudly rather than quietly produce a "future" build that is not one.
      if (!applied) this.error('the future build did not find scribe-data migrations to extend')
    },
  }
}

function futureMarker(): Plugin {
  return {
    name: 'e2e-future-marker',
    transformIndexHtml: (html) => html.replace('<html', '<html data-scribe-build="future"'),
  }
}

export default defineConfig(
  mergeConfig(base as UserConfig, {
    plugins: [futureMigrations(), futureMarker()],
    // Worker bundles are built with their own plugin list.
    worker: { plugins: [futureMigrations()] },
  }),
)
