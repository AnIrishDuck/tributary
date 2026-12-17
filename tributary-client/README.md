# tributary-client

Core TypeScript client library that wraps PGLite and ensures server persistence.

## Overview

The tributary-client library enables end-to-end encrypted database operations with guaranteed server persistence before local commits. It wraps PGLite to provide secure, synchronized database operations.

## Approach

Unlike traditional replication systems, tributary-client ensures that all write operations are persisted on the server before being committed locally. This approach provides stronger consistency guarantees and eliminates the possibility of data loss due to client failures.

For synchronization, the client tracks the last sync index directly in the local database to avoid replaying commands. This eliminates multiple sources of state and ensures consistency.

## Key Features

1. **Persistence Guarantees**: Write operations are sent to the server and confirmed before local commitment
2. **End-to-End Encryption**: All data is encrypted before transmission using tweetnacl
3. **PGLite Integration**: Seamless integration with PGLite for local database operations
4. **Sync State Management**: Sync progress tracked in local database to prevent command replay
5. **Conflict Resolution**: Handles network failures and conflict resolution automatically
6. **Cryptographic Signing**: All operations are cryptographically signed for authenticity

## Architecture

The client library implements a write-through cache pattern where:

1. Write operations are queued locally
2. Operations are sent to tributary-server with cryptographic signatures
3. Server confirms persistence before client commits locally
4. Read operations can be served from local PGLite instance
5. Sync state is tracked in a special `tributary.streams` table in the local database
6. Synchronization handles network disruptions gracefully

### Schemas

We extensively use postgres schemas and the search path to manage multiple
streams within the same database.

Schemas take the following format (each app has a unique `app_id` e.g.
`scribe`; the `app_id` must be a valid sql identifier and cannot contain a
`_`):

- `tributary`: internal key and sync state storage
- `[app_id]_[schema_id]`: materializes all the tables for the relevant stream

The `schema_id` is a unique identifier generated from the stream's public key using the following process:
1. Take the SHA-256 hash of the public key
2. Extract the first 16 hexadecimal characters as the initial schema ID
3. Check if this schema ID already exists in the database
4. If it exists, increment a counter and hash the public key combined with the counter until a unique schema ID is found
5. The final schema ID is guaranteed to be unique within the database

### Internal Schema

Tributary keeps all of its own local state under the `tributary` schema:

- `streams` - key and sequence tracking
  - `id` - stream identifier (derived from public key)
  - `schema_id` - unique schema identifier (derived from public key)
  - `read_key` - required. read key material for the stream. 
  - `write_key` - optional. only present if a write key has been given for the stream.
  - `last_sync_index` - optional. last sequence number from the server that has been
    persisted locally. if NULL, no stream entries have been processed.

## Security Model

### Key Management
- **Write Keys**: NaCl private keys used for signing messages
- **Read Keys**: NaCl private keys used for decrypting operations (can be derived from write keys by hashing the private key)

### Nonce Generation
ENSURE THAT NONCES ARE UNIQUELY AND CRYPTOGRAPHICALLY GENERATED FOR EACH MESSAGE!

Failure to properly generate unique nonces can compromise the security of the entire system.

## Installation

```bash
npm install tributary-client
```

## Usage

### Basic Setup

```typescript
import { TributaryClient, TributaryServer } from 'tributary-client';

const client = new TributaryClient({
  server: new TributaryServer('https://your-tributary-server.com'),
});

const data = client.addWriteKey('scribe', 'your-private-key-url-b64');
```

### Configuration Options

| Option | Type | Description |
|--------|------|-------------|
| `server` | Server | Server implementation (TributaryServer or FakeServer) |
| `db` | PGlite | Optional existing PGlite instance |

## API

The `TributaryClient` object exposes methods for listing and adding streams:

### list()
List all `TributaryStream` objects tracked locally

### addWriteKey(appId, key)
Add a stream with the given private write key and application ID, return the associated `TributaryStream`

### get(appId, id)
Get a `TributaryStream` given an application ID and url-base64 encoded stream ID, `undefined` if are not tracking that stream

### getLocal(appId, id)
Get a `TributaryLocal` given an application ID and url-base64 encoded stream ID, `undefined` if are not tracking that stream

## Stream API

The `TributaryStream` object exposes methods for database operations.

It sets the appropriate schema `search_path` before each operation to ensure that
they operate on the correct set of tables:

### query(query, params?)
Execute SQL query with persistence guarantee

### exec(query, params?)
Execute SQL command with persistence guarantee

### transaction(callback)
Execute SQL transaction with persistence guarantee

### sync()
Sync with server - retrieve and apply remote changes

When syncing, the client:
1. Fetches all operations from the server
2. Filters out operations that have already been processed (based on `last_sync_index`)
3. Applies only new operations to the local database
4. Updates the sync state in the local database

### getFullTable(table)
Gets the fully qualified table name given a short table name.

### local()
Returns a `TributaryLocal` object with the pglite database API and the correct
schema search path set before each operation.

## Local API
The `TributaryLocal` object exposes methods for local (non-synced) database operations.

It sets the appropriate schema `search_path` before each operation to ensure that
they operate on the correct set of tables:

### query(query, params?)
Execute SQL query with persistence guarantee

### exec(query, params?)
Execute SQL command with persistence guarantee

### transaction(callback)
Execute SQL transaction with persistence guarantee

### getFullTable(table)
Gets the fully qualified table name given a short table name.

## Development

### Building

```bash
npm run build
```

### Testing

```bash
npm run test
```

All components must be thoroughly tested. We never use mocks for testing. We prefer fakes where necessary that can be easily substituted for the associated clients for thorough integration testing.

We facilitate testing of this library by creating an interface (Server) for common server operations (put stream entry, get stream entry).

In normal operation, the client will be passed a `TributaryServer(url)` which will perform the necessary raw server requests.

However, in testing this enables us to pass in a `FakeServer` which stores all stream entries in memory. Crucially, this `FakeServer` MUST IMPLEMENT THE SAME HASH AND SIGNATURE VALIDATIONS THAT `tributary-server` DOES.

This will ensure smooth operation when we switch from testing to normal usage.

## Worker Mode

In a browser, the whole client — PGlite, stream crypto, and sync — can run in a
Web Worker so the UI thread never executes a query or replays a sync batch. The
tab gets a proxy with the same API (`TributaryClientApi`, `TributaryStreamApi`,
`TributaryLocalApi`), so application code is the same in both modes.

```ts
// worker.ts
import { PGlite } from '@electric-sql/pglite'
import { EncryptedIdbFs, TributaryServer, serveTributaryWorker } from 'tributary-client'

serveTributaryWorker<{ key: Uint8Array; apiUrl: string }>(({ name, config }) => ({
  db: new PGlite({ fs: new EncryptedIdbFs(name, config.key) as any, relaxedDurability: true }),
  server: new TributaryServer(config.apiUrl),
}))

// main thread
import { connectTributaryWorker } from 'tributary-client'

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
const remote = connectTributaryWorker(worker, { name: 'my-db', config: { key, apiUrl } })

const stream = await remote.client.addWriteKey('app', privateKey)
await stream.query('SELECT 1')               // runs in the worker
```

### The host is application-agnostic

The worker serves a fixed protocol — the Tributary API, background sync, auth
tokens and a small event bus — and runs no application code. Everything an
application can do with it is on `TributaryConnection`, which is what
`connectTributaryWorker` returns:

```ts
// Background sync: fetch, decrypt and replay happen in the worker.
await remote.sync.attach({ appId: 'app', hidden: document.hidden, focus: currentStreamId })
remote.on('sync.status', ({ streams }) => { /* { [streamId]: { currentIndex, finalIndex, complete, hasError, lastSyncedAt } } */ })
remote.on('sync.progress', ({ streamId }) => { /* this stream just advanced */ })
await remote.sync.wake()                     // sync now

// Auth: tokens are minted where the user is signed in and pushed to the worker.
await remote.setAuthToken(session.access_token)
remote.on('auth.refreshNeeded', async () => remote.setAuthToken(await refreshToken()))

// Events between the clients of one database.
await remote.publish('app.ready', true, { sticky: true })
```

Sync runs while at least one client is attached and takes every tracked
stream in turn. A `focus` stream is checked on every pass and the others wait
until it has caught up. Sync slows down when every attached client is
`hidden`. Call `attach` again whenever a tab's visibility or focus changes.

Keeping application code out of the host means the same protocol can be served
by something that cannot load that code — for example a native app shared by
several web apps. The cost is that anything *derived* from synced data
(indexes, caches) is the application's job and happens on its side of the
connection.

### Companions

Work that must happen once for all tabs and off the UI thread can run in a
**companion**: application code started beside the host in whichever worker is
leader. A companion receives a `TributaryConnection` — the same thing a tab
has, minus the message hop — and nothing else, so it would work unchanged
against a host it does not share a thread with.

```ts
serveTributaryWorker(create, {
  companion(connection) {
    return connection.on('sync.progress', async ({ appId, streamId }) => {
      const stream = await connection.client.get(appId, streamId)
      await reindex(stream!.local())
      await connection.publish('app.indexed', streamId)
    })
  },
})
```

`sync.progress` fires the first time a host sees each stream as well as when
it advances, so a companion catches up on anything that was synced while it
was not running. Derived work should therefore be incremental.

### Multiple tabs

Every tab starts its own worker, and the workers for a given `name` elect one
**leader** using a Web Lock. Only the leader runs the callback passed to
`serveTributaryWorker` and opens the database; the other tabs' workers relay to
it over a `BroadcastChannel`. All tabs therefore share one database and one
set of stream state.

- When the leader's tab closes, another tab's worker acquires the lock, opens
  the database from IndexedDB and takes over. Calls made during the hand-over
  wait for the new leader. For calls that were already in flight:
  - reads and other idempotent calls (`query` with a SELECT, `list`, `get`,
    `sync`, blob downloads…) are re-sent automatically;
  - a transaction that had not yet sent its commit is started again and its
    callback re-run, so **transaction callbacks must be safe to run twice**;
  - writes (`exec`, a write through `query`, a transaction whose commit was in
    flight) reject with `LeaderChangedError`, because the old leader may or
    may not have applied them.

  The tab's sync attachment and auth token are handed to the new leader
  automatically; sticky events published by clients are not carried over.
- Transactions are serialised across tabs. If a tab closes with a transaction
  open, the leader rolls it back.
- `config` must be available in every tab, since any tab's worker may become
  leader.

### Ending a session

`remote.close()` disconnects one tab: another tab's worker takes the database
over. Signing out, or deleting the local data, has to reach every tab instead:

```ts
await remote.shutdownAll()   // sign-out: every tab's worker closes; the data is kept
await remote.destroy()       // the same, then delete the local data
worker.terminate()

// In every tab, for when another tab did it:
remote.onClosed((reason) => {
  worker.terminate()
  window.location.reload()
})
```

- `shutdownAll()` resolves once the database is closed in every tab. No worker
  that was running then can open it again, including one in a tab that was
  frozen and heard nothing: each database name has a **generation** number,
  kept in a small IndexedDB database of its own (`tributary-control`), and a
  worker compares its generation with that record before it opens the
  database. `shutdownAll()` raises it.
- `destroy()` needs the worker to say how to delete its data:

  ```ts
  serveTributaryWorker(create, {
    destroy: ({ name }) => deleteIndexedDatabase(`/pglite/${name}`),
  })
  ```

  `destroy` runs in whichever worker holds the leader lock, with the database
  closed in every tab, so nothing can block or race the deletion. The request
  is recorded first: if the tab that asked is closed before the data is gone,
  the next worker to get the lock deletes it before opening anything.
- Both reject with `ShutdownIncompleteError` when they could not finish:
  `code` is `'timeout'` if another tab did not let go of the database in time
  (default 10 s; pass `{ timeoutMs }`), or `'destroy-failed'` if the `destroy`
  callback rejected. A failed deletion stays pending, and until it succeeds
  no tab is given the database: a tab that tries gets
  `onClosed('destroy-failed')`.
- After either call, and after `onClosed`, the connection is finished. Every
  further call rejects (`ShutdownError` in the tabs that did not ask). The
  worker still holds the `config` it was started with, so terminate it.
- A tab retired by a newer build (see below) obeys a shutdown and may call
  `shutdownAll()`, but not `destroy()`.

The worker also needs IndexedDB for the control record, whatever storage the
database itself uses.

### Versions and upgrades

After a deploy a user can have an old tab and a new tab open at once, and the
oldest tab usually holds the leader lock. Two whole numbers decide which tabs
may share a database:

| | Owned by | Covers | Changes |
|---|---|---|---|
| **Protocol version** | `tributary-client` (`PROTOCOL_VERSION`) | the message format between workers, Tributary's own schema, PGlite's on-disk format | when you upgrade `tributary-client` to a release that bumps it |
| **App compatibility version** | your application (`appVersion`, default 0) | your local tables and the meaning of your events | when you bump it |

```ts
serveTributaryWorker(create, { appVersion: 3, companion })
```

Supply `appVersion` here because the page and its worker come from the same
build. **Bump it only when old application code can no longer safely share
the database or the event bus with new application code**: a local-table
change old code would corrupt or misread, or an event whose payload changed
meaning. Most deploys do not bump it, and then old and new tabs simply keep
sharing one leader.

A tab is *behind* if it is lower on either number. Two rules follow:

- **The database remembers the highest versions that have opened it.** A
  worker that is behind that mark closes the database again without touching
  it. This holds even when no newer tab is open.
- **Newer tabs retire older ones.** When a tab from a newer build opens, every
  older tab's worker retires; if one of them was leader it closes the database
  and hands over, and the newer tab leads. The newer tab's calls wait for that
  hand-over instead of going to the old leader.

A **retired** tab can no longer use the database:

- calls that were in flight reject with `LeaderChangedError` (their outcome is
  unknown), as on any hand-over;
- every later call rejects with `UpgradeRequiredError`, which is never retried;
- `remote.onUpgradeRequired(listener)` fires — immediately, if it already
  happened — with the versions the tab needs to reach. `remote.upgradeRequired`
  holds the same value.

The only way out is to load the newer build. For a PWA, a plain reload may be
served the old build again by the service worker, so:

```ts
const ATTEMPTS = 'tributary-upgrade-attempts'

remote.onUpgradeRequired(async () => {
  // Cap the attempts so a tab can never reload in a loop. Clear the counter
  // once the app has started normally.
  const attempts = Number(sessionStorage.getItem(ATTEMPTS) ?? 0)
  if (attempts >= 2) return showUpgradeBanner()   // "Close other tabs and reload"
  sessionStorage.setItem(ATTEMPTS, String(attempts + 1))

  const registration = await navigator.serviceWorker?.getRegistration()
  if (registration) {
    await registration.update()                    // ask the service worker to update
    const incoming = registration.installing ?? registration.waiting
    if (incoming) {
      await new Promise<void>((resolve) => {       // wait for it to activate
        if (incoming.state === 'activated') return resolve()
        incoming.addEventListener('statechange', () => incoming.state === 'activated' && resolve())
      })
    }
  }
  location.reload()                                // then reload
})
```

(The new service worker has to call `skipWaiting()`, or be told to, for the
wait to end while old tabs are open.)

> **Rolling back.** The mark only goes up. Once a build with a higher
> `appVersion` has opened the database on a device, a build with a lower
> number is refused there — so rolling back to it locks that device out until
> you ship a build at or above the mark. If you must roll back code, keep the
> number. The same applies to downgrading `tributary-client` across a protocol
> bump.

### Why not PGliteWorker

`@electric-sql/pglite/worker` forwards every wire-protocol message and every
lock acquire/release as a separate cross-thread message — 35 messages for one
stream read. Worker mode here sends one message per API call. See
`bench/worker-mode` for the benchmark and a real-browser multi-tab test.

### Testing

`FakeWorkerEnvironment` provides in-memory stand-ins for worker ports,
`BroadcastChannel` and Web Locks, so the full tab → worker → leader path
(including tab crashes and leader hand-over) can be tested under Node:

```ts
const env = new FakeWorkerEnvironment()
const tab = env.spawn({ name: 'db', config: null }, () => ({ db: new PGlite(), server: new FakeServer() }))
await tab.remote.client.list()
tab.kill() // simulate the tab closing
```

`tab.deafen()` stops a tab's worker hearing the others, like a frozen tab, and
`env.control` is the origin's control records.
