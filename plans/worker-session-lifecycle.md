# Plan: Session lifecycle in worker mode (sign-out, clear, account switch)

How the worker runtime and Scribe end a session: signing out, clearing local
data, switching accounts and switching storage variant, with any number of
tabs open.

Written against `claude/worker-mode-5-scribe-worker` (the Scribe switch to
worker mode) and the worker runtime on `main`. Everything in "What happens
today" was traced by reading the code; none of it was run.

## Summary

Sign-out and clear are decisions about things every tab shares (the auth
session, the account's database), but today they are carried out as actions on
the one tab that was clicked. Nothing tells the other tabs' workers to stop,
nothing stops one of them from reopening the database, and nothing ties a
tab's open connection to the account it was opened for.

The design has three parts:

1. **Tab: one session scope.** Everything a tab derives from a sign-in (the
   connection, keys, account settings) is owned by one scope keyed by the
   account. When the account the tab sees no longer matches, the scope is
   discarded by reloading the page. This alone fixes the cross-account
   exposure.
2. **Runtime: generations.** Each database name has a generation number stored
   outside the database. Ending a session bumps it. A node from an older
   generation shuts down, and can never open the database again, whether or
   not it received any message. This fixes "signed-out tabs keep the database
   open".
3. **Runtime: destroy under the leader lock.** Deleting a database is a
   recorded intent, carried out by whichever node holds the leader lock, so no
   node can have the database open while it is deleted. If the tab that asked
   goes away, the next lock holder finishes the job. This fixes "Clear does
   not clear".

## What happens today

### 1. Cross-account exposure (also on `main`)

`App.tsx` keeps the client in a module singleton (`clientPromise`) and
`persistence.ts` keeps the connection in another (`current`; `dbInstance` on
`main`). Only `logout()` resets them, and only in the tab that ran it.

Tab A signs out. Supabase broadcasts `SIGNED_OUT`, so tab B's
`onAuthStateChange` sets its session to null and B shows the login screen. B's
`client` state, `clientPromise` and connection are untouched. When a different
user signs in on B, `createTributaryClient` returns the existing promise: the
first account's client. The same code is on `main`, with main-thread PGlite in
place of the worker.

Two further consequences of the same cause:

- **The second user's signing key is written into the first user's
  database.** The `registerHomeKey` effect runs with the stale client and the
  new key pair, and `addWriteKey` stores the secret key in
  `tributary.streams.write_key`.
- **The second user inherits the first user's encrypted-storage setting.** The
  config-check effect returns early when `encryptedStorageEnabled` is already
  known, and B never reset it. Today this is hidden behind the stale client;
  fixing only the singleton would expose it. B also still holds the first
  user's `storageKey` in React state.

So the fix has to cover all session-derived state, not just the client.

### 2. Signed-out tabs keep the database open

`logout()` closes only its own tab's worker. If that worker was leader, the
lock passes to another tab's node, which opens the database
(`TributaryWorkerNode.becomeLeader`) and carries on with background sync. Each
remaining worker also still holds the `init` config, which includes the
at-rest encryption key when encrypted storage is on. Signing out therefore
leaves the decrypted database and its key in memory in every other tab.

### 3. "Clear" with another tab open does not clear

`clearAccount()` closes its own worker and calls `indexedDB.deleteDatabase`.
Closing hands leadership to another tab, which opens the database, so the
delete is blocked. `deleteIndexedDBs` gives up after 2 seconds and the page
reloads, on the assumption that the reload closes the blocking connection. In
worker mode the blocking connection belongs to another tab, so the data
survives. Nothing reports the failure.

### Other paths with the same shape

| Path | Problem |
| --- | --- |
| Encrypted-storage toggle (`AccountPage`) | Wipes the variant being left and reloads this tab only. Other tabs stay on the old variant, block the wipe, and keep writing to it. |
| Session expired at startup (`isSessionExpired`) | Signs out without closing anything; other tabs are in case 2. |
| Sign-out from elsewhere (refresh token revoked) | Arrives as `SIGNED_OUT` from Supabase, or as a failed refresh that pushes an undefined token to the worker. The database stays open in every tab. |
| "No home stream and no seed" recovery | Calls `logout()` then reloads: case 2 for the other tabs. |
| Error screen "Clear Local Data & Retry" | Same as case 3. |
| Legacy database cleanup in `createTributaryClient` | `wipeDatabase('scribe-db')` matches by prefix `/pglite/scribe-db`, which also matches every per-account database. Guarded by the legacy database existing, so it fires once per device at most. |

## Requirements

After any session-ending operation, without depending on a message being
delivered:

- **R1.** A tab never shows, or writes to, a database opened for a different
  account or storage variant than the one it is currently signed in to.
- **R2.** After sign-out completes, no worker in any tab has the account's
  database open or holds its storage key. A tab that could not be reached
  (frozen, crashed) cannot open the database when it wakes.
- **R3.** After clear completes, the account's local databases do not exist.
  If clear is interrupted, it completes before the database is next opened.
  "Completes" is reported truthfully: the caller learns whether the delete
  happened.
- **R4.** The runtime stays application-agnostic. It knows nothing about
  accounts or Supabase.

## Design

### Part 1: one session scope per tab (Scribe)

Define the tab's **identity** as `(userId, storage variant)`, or "signed out".

- All session-derived state moves into one owner: the connection, `client`,
  `server`, `remote`, the derived key pair, `storageKey`,
  `encryptedStorageEnabled`. The module singletons `clientPromise` and
  `current` go away; the owner creates the connection and is the only thing
  that can.
- The owner records the identity it was created for. It is created only from a
  clean tab.
- **Any time the identity the tab observes differs from the owner's, the tab
  reloads.** That covers sign-out here, sign-out elsewhere, another user
  signing in, and a variant change. After the reload the tab reads the auth
  state fresh and shows the login screen, the unlock screen, or the app.
- The same reload happens when the runtime reports that the connection was
  shut down by a peer (Part 2).

Reloading, in place of resetting state field by field, is deliberate. The bugs
above are all a field somebody did not reset, and a reload cannot miss one. It
costs nothing the user notices: every one of these transitions ends on the
login screen or a loading screen anyway. `clearAccount` already reloads.

This part is independent of worker mode, but it ships with the Scribe worker
PR; `main` does not get a separate fix.

### Part 2: generations and shutdown (runtime)

**Control record.** A small IndexedDB database, `tributary-control`, holds one
record per database name: `{ generation: number, destroyPending: boolean }`.
It is outside the database it describes because that database may be
encrypted, unopenable, or about to be deleted. It is opened only for the
length of one transaction, so it never blocks anything. Its location and
fields join the frozen core, like the version mark.

**A node belongs to the generation it read at start.** Three rules:

1. *On being granted the leader lock*, before opening anything, a node reads
   the control record. If `destroyPending`, it runs the destroy (Part 3). Then,
   if the record's generation is not its own, it shuts down; otherwise it
   opens the database as today.
2. *On the bus*, every message carries the sender's generation. A node that
   sees one different from its own acts on nothing in the message and reads
   the control record again. If the record has moved on from its own
   generation it shuts down; if not, the sender is the stale one, and the node
   announces itself so that the sender finds out.
3. *`shutdown` message*: `{ k: 'shutdown', gen }` makes a node read the record
   again in the same way. This is only for promptness; rule 1 is what makes
   it safe.

The record is the only authority. A message is never trusted on its own, so a
record that went backwards (site data cleared with tabs open) cannot set tabs
shutting each other down.

"Shuts down" means what `close()` does today, for a stated reason: fail
pending requests, close the host if leading (flushing the database), release
both locks, and tell the tab `{ k: 'closed', reason }`. The tab side raises
`onClosed(reason)` and the app terminates the worker, which is what drops the
key held in `init`. This is the retire path from the version work with a
different reason, and should share its code.

**New call: `remote.shutdownAll()`.** The node bumps the generation in the
control record, broadcasts `shutdown`, shuts itself down, and then takes the
leader lock once and releases it. Any node queued ahead of it either has
already shut down or does so under rule 1, so when the lock is granted the
database is closed everywhere. Only then does the call resolve. If the lock
is not granted within a timeout, the call rejects with
`ShutdownIncompleteError` (`code: 'timeout'`).

`shutdown` joins the frozen core, so that a future build can always shut down
tabs running an older one. Retired nodes obey it too, and a retired tab may
call `shutdownAll()`; it may not call `destroy()`, because an older build may
not know where a newer one keeps its data.

### Part 3: destroy (runtime)

The runtime does not know where the application keeps its data, so
`serveTributaryWorker` gains an option:

```ts
/** Delete everything create(init) would open. Called with the database closed, under the leader lock. */
destroy?: (init: WorkerInit<Config>) => Promise<void>
```

**New call: `remote.destroy()`.** As `shutdownAll()`, except the control
record write also sets `destroyPending`, and once the node holds the leader
lock it runs `destroy(init)` and clears the flag before releasing. The call
resolves only if the data is gone, and otherwise rejects with
`ShutdownIncompleteError` (`code: 'destroy-failed'`). A tab that later finds a
deletion pending and cannot carry it out is closed with reason
`destroy-failed` and is not given the database.

- Because of rule 1, a destroy that was interrupted (tab closed, browser
  quit) is completed by the next node to hold the lock, of any generation,
  before the database can be opened.
- `destroy` does not open the database and needs no key, so it works from the
  error screen when the database is corrupt.
- A blocked `deleteDatabase` is not success. The runtime exports
  `deleteIndexedDatabase()`, which rejects if the delete is still blocked at
  its timeout; `destroyPending` then stays set and the caller is told. The only thing that can block it is a connection outside
  the runtime, such as a tab still running a build from before worker mode.

### Scribe on top of this

**One coordination name per account.** Today the plain and encrypted variants
use different names, so they have separate locks and two tabs can run on
different variants of one account. Use `scribe-db-<userId>` as the name for
both and pass the variant in the config. Scribe's `destroy` deletes both
variants. Then one `destroy()` clears the account, and a variant change is one
`shutdownAll()`.

| Operation | Steps in the acting tab | Other tabs |
| --- | --- | --- |
| Sign out | `shutdownAll()`; remove root seed; Supabase sign-out (`scope: 'local'`); reload | Node shuts down, tab reloads to the login screen |
| Clear | `destroy()`; if it reports failure, say so and stop; remove root seed; Supabase sign-out (`scope: 'local'`); reload | Same |
| Toggle encrypted storage | Set account config; `destroy()`; reload | Same; reload finds the session still valid and opens the new variant |
| Signed out elsewhere, session expired, token refresh fails for good | Identity change: `shutdownAll()`, reload | Same |
| Another user signs in | Cannot happen with a connection open: the tab reloaded when the previous session ended | |

Every Supabase sign-out Scribe makes passes `scope: 'local'`, so it ends the
session on this device only. The default, `global`, ends it on every device.

Sign-out keeps the local database, as now, including an unencrypted one. Clear deletes it. Stream writes are
sent to the server inside the same transaction as the local write, so the
database holds nothing unsynced, and clearing loses only local-only state.

## Protocol changes

- Bus: `gen` on every message; new `shutdown` kind.
- Port: `closed` gains a `reason` (`'closed' | 'shutdown' | 'destroy-failed'`);
  a new `end` request carries `shutdownAll` and `destroy`.
- Frozen core additions: the control record, `shutdown`.
- Bump `PROTOCOL_VERSION` to 2. No application runs version 1 yet if this
  lands before or with the Scribe switch.

## Testing

No mocks. The runtime tests already use fakes for ports, the bus and locks
(`worker/fakes.ts`); add a fake control store with the same shared-state
shape, and a `destroy` that records calls against the fake database registry.

Runtime (`worker-mode.test.ts`):

- `shutdownAll` with a follower leading: every node closes, the database is
  closed before the call resolves, pending calls fail with the closed reason.
- A node that receives no bus messages is granted the lock after a bump: it
  does not open the database.
- A stale follower's request to a newer leader is refused and it shuts down.
- `destroy` with three nodes: delete runs once, under the lock, after the
  leader closed.
- `destroy` interrupted after the control write: the next lock holder deletes
  before opening; a fresh node then opens an empty database.
- `destroy` blocked: reported as failure, flag stays set, retried later.
- A retired (older-version) node obeys `shutdown`.

Scribe e2e (`session.spec.ts`), each with two pages in one browser context:

- Sign out in A; B shows the login screen; a different user signs in on B and
  sees none of the first account's libraries. Then the first user signs back
  in and their database holds no key of the second user's.
- Sign out in A; B holds no open connection to the account's database (assert
  that `deleteDatabase` from a test page succeeds without `blocked`).
- Clear in A with B open: the account's databases are gone; signing in again
  restores from the server.
- Toggle encrypted storage in A with B open: B ends up on the new variant and
  the old one is gone.
- Clear in A, close A before it finishes, open the app again: the database is
  gone before first use. (May need a hook to pause the destroy.)

## Alternatives considered

**App-only: every tab closes its worker on `SIGNED_OUT`.** Fixes case 2 when
the event arrives. It cannot fix clear properly: the clearing tab has no way
to know the others have closed, or to stop one reopening, so it is back to
waiting and hoping. Any other application on the runtime would have to solve
the same problem again.

**Bus message only, no control record.** Simpler, and enough when every tab is
awake. A node that misses the message reopens the database when it gets the
lock. The version work already chose a durable mark over messages for this
reason.

**Leader performs the delete on request.** Avoids the control record for
clear, but a stale node can recreate an empty database afterwards, and an
interrupted clear is lost.

**`navigator.locks` with `steal`.** Takes the lock but does not close the
previous holder's database.

## Decisions

1. **Every session end reloads the page.** Not a keyed React remount, which
   relies on every piece of session state living under the key: the property
   that failed.
2. **The runtime change is its own PR, ahead of the Scribe worker PR**, which
   is then rebased on it. It changes the frozen core and gets its own review.
3. **No separate fix for `main`.** The cross-account exposure exists there,
   and is fixed when the Scribe worker PR merges with Part 1 in it.
4. **Sign-out is this device only**: `scope: 'local'`.
5. **Sign-out keeps an unencrypted local database.** "Clear" is how it is
   removed.

## To verify during implementation

- That Chrome and Safari do not freeze a tab whose worker holds a Web Lock. If
  they can, a frozen node granted the leader lock stalls `shutdownAll` and
  `destroy` until it wakes; the timeouts above then matter, and this is the
  same hazard as "leader frozen in a background tab" noted on the runtime PR.
- That a tab still running the pre-worker build (main-thread PGlite on the
  same IndexedDB database) is handled at deploy time. It takes no part in the
  locks, so it can block a destroy and can write under a worker-mode leader.
  That is a wider problem than this plan.

## Not in this plan

- **Expired access token on reads.** `TributaryServer` refreshes the token on
  a 401 only in `storeBlob`; the reads a save does first fail with
  `401 - Invalid JWT`. That is fixed separately. The "token refresh fails for
  good" row above depends on it: until reads go through the refresher, a dead
  session shows up as a failed read, not as a session end.

## Order of work

Step 1 is implemented on this branch (`tributary-client/src/worker`, tests in
`test/worker-mode.test.ts` and `test/worker-control.test.ts`, and the
real-browser check in `bench/worker-mode/e2e.mjs`).

1. Runtime PR: control record, generations, `shutdownAll`, `destroy`, with
   fakes and tests.
2. Scribe worker PR, rebased on it: Part 1, single name per account, the
   `destroy` option, the operations table, local sign-out scope, e2e tests.
