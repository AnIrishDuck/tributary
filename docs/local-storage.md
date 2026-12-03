# Local storage

Browser clients keep their PGlite (Postgres 19) database in IndexedDB through
[tomefs](https://github.com/AnIrishDuck/tomefs), a page-cached filesystem.
Only the pages Postgres is working on are held in memory; the rest stay in
IndexedDB. CLI tools use an ordinary data directory on disk.

The local database is a cache. Every write is sent to the server inside the
same local transaction, so a lost or unreadable local database is rebuilt by
syncing. The exceptions are listed under "What is only local".

## Layout

One IndexedDB database per app database, named `tributary-tomefs:<name>`,
with two object stores: `pages` (key `[path, pageIndex]`, 8 KiB pages) and
`meta` (file size, mode, times).

| Module | Role |
|--------|------|
| `tributary-client/src/storageBackend.ts` | Opens storage; serves it to the database worker |
| `tributary-client/src/tomefsStorage.ts` | Builds the PGlite filesystem; Postgres start parameters |
| `tributary-client/src/encryptedStorageBackend.ts` | Page encryption |
| `apps/scribe/scribe-react/src/db/persistence.ts` | Scribe's open/close/wipe logic |

## Two modes

- **Worker mode** — used when the page is cross-origin isolated (COOP/COEP
  headers, as set in `vite.config.ts`). Postgres runs in a worker and reads
  pages on demand from a second worker over a SharedArrayBuffer. Memory is
  bounded. Every query is on disk before it returns. Several tabs share one
  database through PGlite's leader election.
- **Preload mode** — the fallback. The whole database is read into memory at
  startup and changes are written back after each query, in the background.
  A tab closed abruptly can lose the most recent queries (they are re-synced
  from the server). Only one tab may open a database; a second gets
  `DatabaseInUseError`.

Both modes use the same stored format.

## Crash safety

PGlite starts Postgres with fsync disabled, which is unsafe on tomefs: pages
evicted from the cache reach IndexedDB before the WAL that describes them.
**Always start PGlite with `crashSafeStartParams()`**; it turns fsync back on
so the WAL is stored first. Without it, a tab closed during a checkpoint
leaves a database that will not start.

## Encryption at rest

With a key (Scribe derives one from the password with `deriveStorageKey`),
every page is stored as `nonce(24) || secretbox(pageIndex(4) || page)` using
XSalsa20-Poly1305. A key-check record makes a wrong key fail immediately with
`StorageKeyError` instead of reading garbage.

Not protected: file paths, sizes, modification times and page counts (they
reveal roughly how many tables exist and how large they are); and an attacker
who can write to IndexedDB can restore an old copy of a page, or swap pages
with the same index between files, without detection. Modified ciphertext is
detected.

## Upgrading from PGlite 0.3 (Postgres 17)

Postgres cannot open a data directory from another major version and PGlite
has no `pg_upgrade`. After the upgrade:

- Browsers start with an empty database under the new name and sync from the
  server. The old per-account IndexedDB databases (`/pglite/<name>`) are left
  in place; nothing reads them. Remove them with `deleteLegacyDatabases()`
  once the migration has been verified in production, or with the existing
  "clear local data" action.
- CLI tools refuse to open an old directory and print how to move it aside
  (`IncompatibleDataDirectoryError`).

## What is only local

- Library keys imported by a user with no account: there is no home stream to
  hold them, so they live only in the local database. The pre-upgrade
  database is left in place, but the new version cannot read it: these users
  must re-import their keys.
- Writes made while offline that have not reached the server.

## Testing

- `npm test` in `tributary-client` — in-memory by default;
  `TRIBUTARY_TEST_STORAGE=tomefs` or `TRIBUTARY_TEST_ENCRYPTED=1` run the
  whole suite on tomefs, and `TRIBUTARY_TEST_MAX_PAGES=64` forces eviction.
- `npm run test:browser` in `apps/scribe/scribe-react` — real Chromium, both
  modes: persistence, encryption, wrong key, killed tabs, two tabs, wipe.
