# Agents

Guidelines for AI agents working on this codebase.

## Project overview

Tributary is a system for creating collections of end-to-end encrypted data.
See README.md for architecture details.

## Layout

- **supabase/** — database migrations, Deno edge functions and project config
  (`config.jsonc`). Deployed from git; see docs/gitops.md
  - **supabase/preview-seed/** — generates `supabase/seed.sql` (never edit it by
    hand; change `src/fixtures.ts` and run `make seed`)
- **tributary-client/** — TypeScript library wrapping PGLite with persistence
- **tributary-cli/** — TypeScript CLI for debugging and testing
- **apps/scribe/** — markdown document editor app (scribe-data, scribe-cli, scribe-react)
- **apps/scribe/scribe-e2e/** — end-to-end tests: scribe-react in headless Chromium against a local Supabase stack
- **cli-tests/** — bash integration test scripts

## Dependencies & building

This repo uses **npm workspaces** to manage all TypeScript packages from a
single root `package.json`. Run `npm install` (or `make deps`) at the repo root
to install all dependencies. Cross-package references use `"*"` versions
resolved via workspaces. Run `make build-all` to build everything. See
`make help` for all available targets.

**Always run `make build-all` before assuming an error is pre-existing.** Many
packages depend on build artifacts from other packages, and missing builds are
the most common cause of errors. Pre-existing errors are rare — we develop off
of CI and only merge to main when it is passing.

## Testing

Run `make test` to run all tests. Components can be tested individually:

- `make test-client` — tributary-client (vitest)
- `make test-cli-scripts` — cli-tests (bash scripts)
- `make test-preview-seed` — migrations + seed.sql applied to PGlite and verified
- `make e2e` — scribe end-to-end tests (see below)

### End-to-end tests

`make e2e` starts a throwaway local Supabase stack in Docker (migrations,
Auth, Storage, the edge functions) plus the built scribe-react app, runs the
Playwright tests in `apps/scribe/scribe-e2e/` in headless Chromium, and stops
everything again. Use it to check any change that affects what a user sees or
how data syncs. To iterate, `make e2e-up` once, `make e2e-run` as often as
needed, then `make e2e-down`. See `apps/scribe/scribe-e2e/README.md` for
debugging failures and writing tests.

**We never use mocks.** We prefer fakes that can be substituted for real clients
for thorough integration testing.

## Crypto

We use **url-safe base64** (not standard base64) almost everywhere. Use
libraries like `urlsafe-base64` — not standard base64 utils. Stop and ask the
user if you think standard base64 is needed.

For TypeScript crypto: tweetnacl / tweetnacl-ts.

## Important

- **Do not start servers**, apart from the e2e stack through the `make e2e*`
  targets, which start and stop their own. Ask the user if you need any other
  server running. Always `make e2e-down` when done with `make e2e-up`.
- All components must be thoroughly tested.
