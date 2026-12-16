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
every test, and stops the stack again. A warm run takes about 1.5 minutes;
the first run on a machine also pulls the Supabase images.

To iterate, keep the stack up between runs:

```bash
make e2e-up                       # start once (~30s warm)
make e2e-run                      # run all tests against it, as often as you like
cd apps/scribe/scribe-e2e && E2E_STACK=external npx playwright test sync   # one file
make e2e-down                     # stop everything
```

`make e2e-up` rebuilds the app, so rerun it after changing app code.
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
5. Builds `scribe-react` pointed at the stack and serves it on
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

## Token expiry tests

`auth-expiry.spec.ts` needs access tokens that expire while a test runs, so it
is skipped unless the stack was started with a short token lifetime:

```bash
E2E_JWT_EXPIRY=100 make e2e-up
make e2e-run                      # every test, now with 100-second tokens
make e2e-down
```

Keep the lifetime above 90 seconds: below that the Supabase client considers
every token about to expire and refreshes it on every call. These tests wait
for tokens to expire, so each takes two to four minutes.

## Known bugs

These tests are marked `test.fail()`; remove the mark once the bug is fixed.

- `auth-worker.spec.ts`, "signing out on one tab stops the worker of the other
  tab": the other tab shows the login screen but keeps its worker running,
  with the signed-out user's database open.
- `auth-worker.spec.ts`, "after a sign-out on another tab, a different user
  signing in here does not get the first user's database": the next user to
  sign in on that tab is attached to the previous user's local database.
- `auth-expiry.spec.ts`, "a write made after the token expired in a hidden tab
  is retried with a fresh token": the save fails with `401 - Invalid JWT`
  instead; only uploads ask for a fresh token, and a save reads first.
