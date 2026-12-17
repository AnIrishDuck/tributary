# Plan: Cold-Start Result Cache

A persistent, optionally-encrypted, LRU-bounded cache of *read results*, used to
paint a view while the local database is still loading. It replaces the earlier
"SQL query cache" design in this file; the file keeps its name so existing links
still resolve.

> **Revised December 2026.** The first version of this plan (#225) predates
> worker mode (#249, #251) and was built on three assumptions that do not hold.
> See [What changed and why](#what-changed-and-why). Phase 1 of the old plan
> (the generic LRU) is implemented on branch
> `claude/sql-query-cache-phase-two-l6YoM` but was never merged; it is reused
> here with fixes.

---

## Problem

PGlite cannot answer a query until its whole data directory has been copied
from IndexedDB into memory (and, for encrypted accounts, decrypted). A database
that is already on the device therefore still takes seconds to open. Re-entering
a Scribe Android activity that was evicted pays this every time.

Worker mode does not remove the cost; it moves it. In #251 the database lives in
the leader tab's worker, so the UI thread stays responsive, but nothing can be
read until the leader has opened the database. Two consequences:

- **Only the first tab is affected.** A second tab attaches to a leader that is
  already warm and never sees a cold start. The cache is a first-tab feature —
  which is exactly the single-tab Android case.
- **The tab can do useful work while it waits.** The main thread is idle during
  the load and can read IndexedDB itself.

So: while the worker loads the database, the tab reads the last known result
for the view from a small separate IndexedDB store and renders it. When the
database is ready the real result replaces it.

---

## What changed and why

| Old plan | Finding | Revised |
|---|---|---|
| Cache keyed by `(stream, sql, params)`, consumed through `useStreamQuery(stream, sql, params)`. | No React package issues SQL. Every UI read goes through a `scribe-data` helper (`getVersionPosition`, `validateLinks`, …) that runs several dependent queries. The hook had no call sites. | Cache the **helper's result**, keyed by a caller-supplied key. |
| `stream.lastBlobIndex` tags each entry and tells known-current from known-stale. | `lastBlobIndex` is the sequence number of this session's last *write*: null until the session writes, never advanced by sync, never loaded from disk. It says nothing about local tables (indexes, drafts, linked-library cache), and is hard-coded null on `RemoteTributaryLocal`. | **No validity oracle.** A cached result is provisional until the real one arrives; that is all the UI needs to know. |
| `consistencyState$` observable on `TributaryClient`, fed by an event from `EncryptedIdbFs`. | In worker mode the client lives in the leader's worker and does not exist until the database is open. Sync status already reaches tabs as the `sync.status` and `scribe.syncStatus` events. | The tab derives **one** new signal, "database ready", from its own connection. Sync status is unchanged. |
| Cached result rendered on every mount, then swapped. | On a warm database the real result arrives in milliseconds; showing a stale one first only adds a flicker. | The cache is **read only while the database is not ready**. |
| One IndexedDB database, `tributary-cache`, for everything. | Scribe isolates accounts by database name (#101) and `wipeDatabase` deletes by that name. A shared cache would outlive "clear account" and mix accounts. | Cache database is **named after the account database**. |

The stale-while-revalidate idea, LRU-only eviction, reuse of the storage key and
the generic LRU core all carry over.

---

## Design

### Where the cache lives

On the **tab's main thread**, in its own IndexedDB database.

- It must answer before the worker has loaded anything, so it cannot live in
  the host. Putting it in the tab's own worker node would work but waits on
  worker start-up and module load for no benefit.
- The tab already holds the storage key (it passes it to the worker in
  `ScribeWorkerConfig`), so encryption needs nothing new.
- **The worker protocol does not change.** No new method, no `PROTOCOL_VERSION`
  bump, nothing for a non-JS host to implement.

Several tabs may write the same cache database. IndexedDB transactions make that
safe, and since every entry is only ever a provisional answer, last-writer-wins
is fine.

### Consistency model

```
result cache  ──►  local database  ──►  remote stream
(provisional)      (authoritative locally)   (truth)
```

A cached result means "what this view showed last time", nothing more. There is
no invalidation: writes and sync do not touch the cache. The next real read of a
key overwrites its entry. Entries leave only by LRU pressure, by a version change
(below), or when the account's local data is wiped.

### The hook

```ts
function useCached<T>(
  key: CacheKey,                 // e.g. ['versionPosition', streamId, blockUuid, versionUuid]
  fetch: () => Promise<T>,       // the real read, against the client
  deps: unknown[],
): { data: T | undefined; provisional: boolean; error?: Error }
```

Behaviour:

1. Start `fetch()` immediately. Calls made before the database is open simply
   wait in the worker; nothing special is needed.
2. If the database is **not ready**, also read the cache. If it hits and `fetch`
   has not resolved yet, render it with `provisional: true`.
3. When `fetch` resolves, render it with `provisional: false`. If the encoded
   result differs from what this tab last stored for the key, write it to the
   cache; otherwise skip the write.
4. If the database is **ready** at mount, skip the cache read entirely.
5. If the cache is unavailable (no IndexedDB, quota, corrupt entry) the hook
   behaves as a plain fetch. A cache failure is never surfaced as `error`.
6. If `fetch` rejects, `error` is set and any provisional data stays on screen.
   This covers `UpgradeRequiredError`: the user keeps reading while the reload
   prompt shows. `LeaderChangedError` on reads is already retried by
   `RemoteTributary`.

Rules for callers:

- **Never seed editable state from provisional data.** `EditorPage` must wait
  for `provisional === false` before loading a note into the editor, or the
  user edits a stale copy. The cache is for read views.
- The key must be computable without the worker — from route parameters, not
  from the result of `client.get()`.
- `null` / `undefined` results are **not cached**. A cached "not found" would
  flash the missing-note page for a note that has since synced in.
- Results that the codec cannot represent, or that exceed the per-entry cap
  (1 MiB), are not cached.

### Keys, versions and the codec

Stored key: `hash(version ‖ canonicalJSON(key))`, SHA-256, hex. Hashing keeps
slugs and titles out of IndexedDB key space. In encrypted mode the hash is keyed
with the storage key so low-entropy slugs cannot be guessed from it.

`version` is two parts:

- the cache's own format number (codec changes), and
- an **application-supplied string**. Helper result shapes change between
  builds, and rendering an old shape in new code is a crash. Scribe passes its
  build identifier, so every deploy starts with an empty cache for that build —
  one uncached cold start per deploy, and no version to remember to bump.

Because the version is in the key, an old tab and a new tab can share the
database without clearing each other's entries; superseded entries age out by
LRU.

Codec: JSON with tagged wrappers for the non-JSON values helpers return —
`Date`, `Uint8Array` (url-safe base64, per project convention), `bigint`. Objects
are encoded with sorted keys so the encoding doubles as the equality check in
step 3 above. Anything else (functions, class instances) makes the result
uncacheable.

Each entry's tag is its stream id, so one library's entries can be dropped
without touching the rest.

### Storage

- Database name: `` `${accountDbName}-cache` `` — required, no default. The
  account name already distinguishes encrypted from plaintext databases.
- Object stores, all created at version 1: `result` and `blob` (reserved for the
  blob cache, so adding it needs no IndexedDB upgrade across open tabs), each
  with a companion metadata store holding `{ key, size, lastAccess, tag }`.
- Bounds: 2000 entries and 16 MiB for `result`. LRU by `lastAccess`.
- Encryption: when the account uses encrypted storage, values are sealed with
  the same key via `encryptBlob` / `decryptBlob`. Metadata (size, timestamps,
  stream id) is not encrypted. A value that fails to decrypt is a miss and is
  deleted.
- Wipe: Scribe's `wipeDatabase(dbName)` also deletes `${dbName}-cache`.
  `wipePGlite` already deletes every database. Logout leaves the cache in place,
  as it leaves the database.

### "Database ready"

`RemoteTributary` gains `readonly ready: Promise<void>` (and a synchronous
`isReady`), resolved when the first response from a leader arrives. The `leader`
message itself is not the signal: a node announces leadership when it wins the
lock, before its host has finished opening the database. The connection already
sends `events.snapshot` on every `leader` message, so its first reply is the
natural trigger. This is tab-side only.

For in-process clients (CLI, tests, the pre-#251 provider) the hook is given an
already-resolved signal and so never reads the cache.

Scribe shows "Loading database…" in the existing sync indicator while
`!isReady`, then falls through to the sync status it shows today.

### Prerequisite: the start-up gate

On reload, `App.tsx` waits for a network `getAccountConfig` call before it
starts the client at all, to learn whether the account uses encrypted storage.
That round trip sits in front of everything in this plan. Cache the flag per
user in `localStorage`, start with the cached value, and refresh it in the
background.

For **encrypted accounts** the storage key is not persisted, so a reload stops
at the password prompt. The cache cannot paint before that, and this plan does
not change it. It still covers the database load that follows the prompt.

---

## Work

### 1. Measure (do this first)

Nothing below is worth building without numbers from the target device.

- Time the initial IndexedDB → memory load in `EncryptedIdbFs` and
  `FlushOnCloseIdbFs`: file count, bytes, elapsed. Log through `logger`.
- On the tab, log elapsed from `openTributary()` to `ready`.
- Record both for a realistic library on a mid-range Android WebView, encrypted
  and plaintext.

Tests: the load reports the byte and file counts it logs (return them as a
typed result so a test can assert on them).

**Decision point:** if open-to-ready is already short enough that a provisional
paint would not be noticed, stop here.

### 2. Remove the start-up gate

- Persist the `encryptedStorage` flag per user; start from it; revalidate in the
  background.
- Tests: second start does not wait on the network; first start still does.

### 3. Land the generic LRU (`tributary-client/src/cache/`)

Rebase the Phase 1 commit (only `src/index.ts` conflicts; its 21 tests pass on
current `main`) and fix:

- **Byte accounting.** `evict()` runs after every `put` and totals bytes by
  walking every record *including its value*. Split metadata into its own store
  so eviction reads only small records, and run it at most once per burst of
  writes.
- **LRU on read.** `get` never updates `lastAccess`, so eviction is by last
  write. Touch on read, throttled (skip if touched in the last minute).
- **Naming.** Remove the default `tributary-cache` database name; the caller
  must supply one.
- **Namespaces.** Create `result` and `blob` up front.
- **`clear()`** uses `objectStore.clear()` instead of one transaction per key.
- **Hot mirror.** Drop the in-memory mirror: the cache is read only during cold
  start, when the mirror is empty.

Tests (fake-indexeddb, no mocks): eviction by count and by bytes; read keeps an
entry alive; eviction does not load values; tampered ciphertext is a miss and is
removed; two stores on one database see each other's writes; `clearByTag` is
exact.

### 4. Result cache, codec and ready signal (`tributary-client`)

- `cache/resultCache.ts`: key derivation, version handling, codec, per-entry
  cap, skip-if-unchanged.
- `worker/remote.ts`: `ready` / `isReady`.
- Tests: codec round-trips `Date`, `Uint8Array`, `bigint`, nested and
  key-order-insensitive; uncacheable values are skipped, not thrown; entries
  written under one version are invisible under another; keyed hashing in
  encrypted mode; `ready` resolves on the first leader response, not on the
  `leader` message, and stays resolved across a hand-over
  (`FakeWorkerEnvironment`).

### 5. Hook and Scribe wiring (after #251 merges)

- `scribe-react-common/src/hooks/useCached.ts`, plus a provider that opens the
  cache as soon as the account database name and (if any) storage key are known
  — above `TributaryProvider`, so it does not wait for the client.
- First consumers: the note view path — note body by slug, `getVersionPosition`,
  `validateLinks`, collection ancestry. Then the note list.
- `EditorPage`: gate editor initialisation on `provisional === false`.
- `wipeDatabase` deletes the cache database.
- "Loading database…" state in the sync indicator.
- Tests: provisional then real; no cache read when ready; real result that
  resolves first wins; unchanged result does not rewrite; `null` is not cached;
  cache failure degrades to plain fetch; rejected fetch keeps provisional data.
  One e2e test (`make e2e`): open a note, reload, and see its content before the
  database reports ready.

---

## Non-goals

- **Caching SQL.** `stream.query()` and `local().query()` are unchanged and
  uncached.
- **Live refresh.** Re-running a view's read when sync advances is a separate
  problem; this cache neither helps nor hinders it.
- **Persisting the storage key** to skip the password prompt on encrypted
  accounts.
- **Speeding up the database load itself** (lazy or paged filesystem). That
  would remove the need for this cache and is a much larger project.

## Later: blob cache

`useBlob` currently keeps object URLs in memory for the life of the page. A
persistent blob cache can reuse the same LRU with the reserved `blob` store,
keyed by root hash. Blobs are content-addressed and immutable, so a hit needs no
revalidation and none of the provisional machinery above.

## Open questions

- What open-to-ready time is the bar for step 1's decision?
- If the background refresh in step 2 finds the `encryptedStorage` flag differs
  from the stored one (changed on another device), what should this device do —
  reload, or prompt?
- Is one uncached cold start per deploy acceptable, or should Scribe supply a
  hand-maintained version instead of its build identifier?

## Key files

- `tributary-client/src/worker/remote.ts` — tab connection; gains `ready`.
- `tributary-client/src/worker/node.ts` — when leadership is announced relative
  to the host opening.
- `tributary-client/src/encryptedIdbFs.ts` — load path to time; `encryptBlob` /
  `decryptBlob`.
- `tributary-client/src/cache/` — LRU and stores (from the Phase 1 branch).
- `apps/scribe/scribe-react/src/App.tsx` — start-up sequence, storage key,
  account config gate.
- `apps/scribe/scribe-react/src/db/persistence.ts` — `openTributary`,
  `wipeDatabase`.
- `apps/scribe/scribe-react-note/src/pages/NoteViewPage.tsx`,
  `EditorPage.tsx` — first consumers.
- `apps/scribe/scribe-react-common/src/hooks/useBlob.ts` — existing in-memory
  blob cache.
