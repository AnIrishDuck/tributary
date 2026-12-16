# tributary-preview-seed

Builds `supabase/seed.sql`: a confirmed test user plus that user's scribe
libraries, as the signed, encrypted stream entries the server stores. Local
stacks (`supabase start`) and Supabase preview branches load it; production
never does. See [docs/gitops.md](../../docs/gitops.md).

The entries come from the real client and `scribe-data` code running against
`FakeServer`, which enforces the same signature and hash-chain rules as the
edge function. Keys come from the test password exactly as the app derives
them. Logging in as the test user therefore shows real libraries.

Login: **preview@tributary.test** / **tributary-preview** (public, preview only).

```bash
# after changing src/fixtures.ts (needs tributary-client and scribe-data built)
npm run generate --workspace=tributary-preview-seed
```

```bash
npm test --workspace=tributary-preview-seed
```

The tests apply every migration and the committed `seed.sql` to PGlite, with
stand-ins for Supabase's `auth` and `extensions` schemas. They then check the
test user's password hash against the derived auth key, replay every stream
entry through `FakeServer`, and read the libraries back with the test
credentials. They also fail if `seed.sql` is older than `fixtures.ts`.

`npm run verify` checks a running stack end to end: public reads, sign-in,
an unauthenticated write being refused, an authenticated write, account
config, and a blob upload through the `tributary-blobs` bucket. CI runs it
against `supabase start`. It writes data, so it only targets localhost unless
`VERIFY_ALLOW_REMOTE=1` is set for a preview branch.
