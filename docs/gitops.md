# Database GitOps and preview environments

The Supabase project (schema, edge functions, storage bucket, auth settings for
previews) is defined in `supabase/` and deployed from git:

- **Pull request** that changes anything under `supabase/`: Supabase creates a
  preview branch: a fresh database with every migration applied, `seed.sql`
  loaded and the edge functions deployed. The Vercel preview of scribe-react for
  that PR talks to it, and you can log in as the seeded test account.
- **Merge to `main`**: Supabase applies the new migrations to production,
  deploys the edge functions and creates any storage buckets declared in the
  config.
- **CI** (`.github/workflows/ci.yml`) builds the same stack locally on every
  such PR and drives it with the app's client code before anything merges.

## What lives where

| Path | What it is |
| --- | --- |
| `supabase/config.jsonc` | Project config: functions (`verify_jwt`), the `tributary-blobs` bucket, auth settings for local/preview, seed path. |
| `supabase/migrations/` | Schema, forward-only. Applied to production on merge. |
| `supabase/seed.sql` | **Generated.** Test user plus real signed, encrypted streams. Local and preview databases only. |
| `supabase/preview-seed/` | Generates `seed.sql` (`fixtures.ts` holds the content), tests it, and `verify` checks a running stack. |
| `apps/scribe/scribe-react/serverEnv.ts` | Picks which Supabase project a build talks to; on Vercel previews it uses the PR's branch. |

Preview login: **preview@tributary.test** / **tributary-preview**. These
credentials are public; the account only exists in local and preview databases.

## One-time setup

Use the CLI through `npx supabase@3.5.0` (the version the config was written
with). Run it from the repository root. In CLI 3.x most commands target the
*local* stack by default; `--remote` makes them target the linked project.

### 1. Reconcile the repository with production

Do this before enabling anything. Nothing here changes production except the
optional `migration repair`, which only edits the migration history table.

1. Log in and link:

   ```bash
   npx supabase@3.5.0 login
   ```

   ```bash
   npx supabase@3.5.0 link --project-ref <production-project-ref>
   ```

2. **Migration history.** Production must record every file in
   `supabase/migrations/` as applied, or the first deploy will try to run old
   migrations again.

   ```bash
   npx supabase@3.5.0 migration list --remote
   ```

   - Every row should have both a Local and a Remote version.
   - A migration that shows **only Local**, but whose changes you know are in
     production (for example it was pasted into the SQL editor), gets marked
     as applied:
     `npx supabase@3.5.0 migration repair --remote --status applied <version>`.
     Only do this when it really is applied; otherwise leave it, and the
     first deploy will apply it.
   - A version that shows **only Remote** is a migration production has but
     the repo doesn't. Recover it with `npx supabase@3.5.0 migration fetch --remote`.
     It writes every migration in production's history, so check `git status`
     and commit only the files that are new.

3. **Hand-made changes.** Look for schema changes made in the dashboard that
   no migration describes:

   ```bash
   npx supabase@3.5.0 db diff --remote
   ```

   Empty output means no drift. Otherwise either keep the change by saving it
   as a migration (`npx supabase@3.5.0 db diff --remote -f capture_prod_drift`),
   or undo it in production. A migration saved this way is new to production's
   history, so mark it applied:
   `npx supabase@3.5.0 migration repair --remote --status applied <its version>`.

4. **Postgres version.** Run
   `npx supabase@3.5.0 db query --remote --read-only "show server_version"`
   (or check Settings → Infrastructure). Set `db.major_version` in
   `supabase/config.jsonc` to that major version (currently `17`).

5. **Config differences.**

   ```bash
   npx supabase@3.5.0 config diff
   ```

   This compares `config.jsonc` with production. Auth and API settings are not
   pushed to production on merge, so differences there only affect local and
   preview stacks. Still copy over the ones that change behaviour so previews
   act like production: `site_url`, `enable_signup`, `jwt_expiry`,
   `minimum_password_length`, email confirmation, SMTP and templates. Keep
   `https://*.vercel.app/**` in `additional_redirect_urls`; previews need it.
   Don't run `supabase config push`: it would overwrite production's auth
   settings.

6. **Edge function JWT setting.** In the dashboard, open Edge Functions →
   `stream` and `blob` and note whether JWT verification is enforced. The
   config sets `verify_jwt: false` for both. That is safe: the handlers check
   user tokens themselves for every write and for account config, and stream
   reads are public by design. It also lets clients use the newer non-JWT
   publishable keys. **Merging applies this setting to production.** If you
   want production to keep enforcing JWTs, change both to `true` before
   merging.

7. **Storage bucket.** In Storage, check that `tributary-blobs` is private and
   note any file size limit or MIME type restriction. Mirror those under
   `storage.buckets.tributary-blobs` in the config (`file_size_limit`,
   `allowed_mime_types`). Merges create or update the bucket from the config.

8. **Secrets.** Nothing to do: the functions use only the `SUPABASE_URL`,
   `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` variables, which
   Supabase provides in every project and branch.

9. Commit any changes from steps 2 to 7. Merge once CI is green. Merging
   before step 2 of the next section changes nothing in production.

### 2. Turn on branching and deploy-on-merge

Branching needs a paid Supabase plan. Each preview branch is billed for
compute by the hour while it exists.

1. Dashboard → Project Settings → Integrations → **GitHub**: connect
   `AnIrishDuck/tributary`.
   - **Supabase directory**: the directory that *contains* `supabase/`, here
     the repository root (`.`). If the form wants the folder itself, give
     `supabase`.
   - **Production branch**: `main`, with **Deploy to production** on.
   - **Automatic branching** on, with **Supabase changes only** on, so only
     PRs that touch `supabase/` get a preview database. Set a **Branch limit**
     to cap cost.
2. If the dashboard asks, enable branching on the Branches page.
3. **Trial run.** Open a PR that touches `supabase/`. Adding a sentence to
   `supabase/README.md` is enough. Then check:
   - The PR gets a Supabase check. Its details, and Dashboard → Branches, show
     migrations, seed and functions finishing.
   - Run the end-to-end check against the branch. It writes a note, a config
     entry and a 64 KiB blob there, so only point it at a preview branch:

     ```bash
     npx supabase@3.5.0 branches get <branch-name> -o env
     ```

     (or copy the URL and anon key from the branch's API settings in the
     dashboard)

     ```bash
     VERIFY_ALLOW_REMOTE=1 SUPABASE_URL=<branch API URL> SUPABASE_ANON_KEY=<branch anon key> npm run verify --workspace=tributary-preview-seed
     ```

   - Close the PR: the preview branch is deleted.

### 3. Point Vercel previews at the preview branches

1. Dashboard → Project Settings → Integrations → **Vercel**: connect the
   scribe-react Vercel project. Turn on syncing environment variables for
   preview branches.
2. Vercel → Project → Settings → Environment Variables: keep `VITE_API_URL`,
   `VITE_API_KEY` and `VITE_SUPABASE_PROJECT_URL` set for **Production**.
   On preview builds (`VERCEL_ENV=preview`), the build uses the
   integration's variables instead whenever it has both a URL and a key for
   the branch (see `serverEnv.ts`). Otherwise it uses the `VITE_*` values,
   so PRs without a preview database keep working as they do today.
3. Open the trial PR again, or push to it, and check the Vercel preview:
   - In the preview's Environment Variables, the integration should have
     written a URL (`SUPABASE_URL` or `NEXT_PUBLIC_SUPABASE_URL`) and a key
     (`SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` or a
     `*_PUBLISHABLE_KEY`) for the branch. If it uses other names, add them to
     `INTEGRATION_URL_VARS` / `INTEGRATION_KEY_VARS` in `serverEnv.ts`.
   - In the browser's network tab, requests should go to the branch's
     `<ref>.supabase.co`, not production's. If Vercel built before the Supabase
     branch was ready, redeploy the preview once the Supabase check is green.
   - Log in as preview@tributary.test / tributary-preview. You should see the
     Field Notes and Scratchpad libraries.

## Day to day

- **Schema change**: `npx supabase@3.5.0 migration new <name>`, write the SQL,
  run `make test-preview-seed`, open a PR. CI and the preview branch both
  build the database from scratch. Merging applies it to production. Never
  edit a migration that has been merged; write a new one, including to undo
  one.
- **Test data change**: edit `supabase/preview-seed/src/fixtures.ts`, then
  `make seed`, and commit `supabase/seed.sql`. A test fails if the seed is
  stale. The file differs on every regeneration because encryption uses fresh
  nonces.
- **Seed change on an open PR**: if the preview database doesn't pick it up,
  delete that branch on the Branches page; the next push recreates it.
- **Auth/API settings in production** are not deployed by merges. Change them
  in the dashboard and mirror them in `config.jsonc` so previews match.
- **Failed production deploy**: the GitHub check on the `main` commit shows the
  failing step. Migrations are forward-only: fix with a new migration rather
  than a revert.
