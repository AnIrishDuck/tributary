# scribe-e2e

End-to-end tests for scribe: the real `scribe-react` build, driven by
Playwright in headless Chromium, against a complete local tributary backend
(Postgres, Auth, the data API, Storage and the `stream` / `blob` edge
functions) running in Docker.

Nothing here talks to a hosted Supabase project. Each run gets a fresh
database with the repo's migrations applied, and every test creates its own
user, so tests are independent and can run in parallel.

## Running

From the repo root:

```bash
make e2e
```

That installs this package's dependencies if needed, starts the stack, runs
every test, and stops the stack again. A warm run takes about 5 minutes;
the first run on a machine also pulls the Supabase images.

To iterate, keep the stack up between runs:

```bash
make e2e-up                       # start once (~30s warm)
make e2e-run                      # run all tests against it, as often as you like
cd apps/scribe/scribe-e2e && E2E_STACK=external npx playwright test sync   # one file
make e2e-down                     # stop everything
```

`make e2e-up` rebuilds the app, so rerun it after changing app code; with the
stack already up, `npm run stack:app` here rebuilds and restarts only the app.
`E2E_SKIP_BUILD=1` skips rebuilding `tributary-client` and `scribe-data`.

### When a test fails

- `test-results/<test>/error-context.md` has the error plus an accessibility
  snapshot of the page, which is usually enough to see what went wrong.
- Screenshots of every device's page are attached to the failing test
  (`test-results/` and `npx playwright show-report`).
- `E2E_TRACE=1` records Playwright traces for failing tests. Traces are off by
  default because they cost a lot of CPU.
- Stack logs are in `.stack/*.log` (`functions.log` has the edge functions'
  output). While the stack is up, `.stack/env.json` has its URLs and the
  local-only, well-known Supabase keys.

## What the stack is

`scripts/stack.mjs up`:

1. Starts the Docker daemon if none is running and it can (cloud agent
   sessions have `dockerd` installed but not running); `down` stops it again.
2. Builds `tributary-client` and `scribe-data`.
3. Assembles a Supabase project in `.stack/project/` from
   [`stack/config.jsonc`](stack/config.jsonc), `supabase/migrations/`, and the
   edge functions **bundled into self-contained files** with Deno. Bundling
   happens on the host because containers in cloud agent sessions have no
   outbound network, so the edge runtime can't fetch the functions' `esm.sh` /
   `jsr:` imports itself.
4. `supabase start` (with the services the tests don't use excluded), seeds
   the `tributary-blobs` bucket, and runs `supabase functions serve`.
5. Builds `scribe-react` pointed at the stack, twice (see
   [Two builds of the app](#two-builds-of-the-app)), and serves it on
   <http://127.0.0.1:55300/> with the same headers as `vercel.json`.

The stack uses project id `tributary-e2e` and ports 553xx (API on 55321,
Postgres on 55322, Mailpit on 55324), so it never collides with a
developer's own `supabase start` on the default 543xx ports.

This package is not an npm workspace: it depends on the Supabase CLI and Deno
(~360MB together), which the rest of the repo doesn't need.

## Requirements

- Docker, or root and `dockerd` so the script can start it.
- Network access to the npm registry, `ghcr.io` and
  `pkg-containers.githubusercontent.com` (Supabase images), and `esm.sh`
  (the app loads React from it at runtime, and the functions' imports are
  fetched from it while bundling). In Claude Code cloud sessions this is the
  "tributary" environment.
- Chromium for Playwright. Cloud sessions have it preinstalled (the pinned
  `@playwright/test` version matches it); elsewhere run
  `npx playwright install chromium`.

## Writing tests

Use the fixtures and actions in [`tests/helpers.ts`](tests/helpers.ts):

- `createUser()` creates an account the way production does (admin-created
  user plus recovery link); `onboard(page, user)` sets the password, which
  also creates the user's home library. `login(page, user)` signs in.
- `newDevice()` opens a fresh browser context: a separate "device" with empty
  local storage. Use two of them to test sync.
- Every device is watched for console errors, uncaught exceptions and failed
  requests to the stack; any unexpected one fails the test. Declare expected
  ones with `allowProblem(/pattern/)`.

### Several tabs

Tabs of one browser share one local database through the Tributary worker:
each tab's worker joins an election, and the leader owns the database and
background sync. [`tests/tabs.ts`](tests/tabs.ts) has what a multi-tab test
needs:

- `seed(newDevice)` gives a user with a library and a note; `openTab(page)`
  opens another tab in the same browser; `writeNote` / `expectNotes` /
  `expectNotesOnServer` write through one tab and check the others and the
  server.
- `expectElection([tabs])` waits until exactly those tabs are in the election
  and says which one leads. The app does not show this anywhere, so it is read
  from the Web Locks the election is made of (`navigator.locks.query()`).
- `databaseState(page)` reads which migrations each library has had, by
  starting one more worker from the app's own worker script and asking the
  leader over the wire protocol.

Taking a leader away rejects writes that were in flight. Tests that do it
declare what the app logs about that (`allowProblem(HAND_OVER_NOISE)`).

### Two builds of the app

The app server holds two builds: `current`, the app as it is in the repo, and
`future`, the same sources plus what a later release might add: a local
migration, a synced migration and a marker on `<html>`
([`future/vite.config.ts`](future/vite.config.ts)). Every browser gets
`current` until a test calls `deploy(page, 'future')`, which sets a cookie on
that browser context only. From then on its page loads are served the future
build, while tabs that are already open keep running what they loaded: a
deploy, as that one browser sees it. `deploy(page, 'current')` is a rollback.

The app is a PWA, so a deploy reaches a browser through its service worker,
one page load late. `openTabOn(page, build)` and `reloadOnto(page, build)`
take care of that. See [`tests/upgrade.spec.ts`](tests/upgrade.spec.ts).

To give the future build something else, extend `future/vite.config.ts`; it
fails the build if the code it patches has moved.

## Known bugs

Tests marked `test.fail()` document bugs and gaps; each has a comment saying
what goes wrong. Playwright reports it when one starts passing: remove its
`test.fail()` then.

- `multi-tab.spec.ts`: after signing out in one tab the other tabs keep the
  database open; a different user signing in on such a tab's login screen is
  shown the first account's libraries; signing out logs errors; "Clear" with
  another tab open leaves the local database in place; a tab whose worker
  died never recovers.
  One more is described in a comment but not asserted, because it depends on
  timing: a save interrupted by a hand-over is reported as failed although it
  often went through, and saving again then duplicates the note.
- `upgrade.spec.ts`: while a tab on the old release leads, a tab on the new
  release does not get its new local migrations outside the home library.
