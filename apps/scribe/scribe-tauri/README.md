# scribe-tauri

Native shell for Scribe, built with [Tauri 2](https://v2.tauri.app). It hosts
the `scribe-react` web bundle in the platform webview (WKWebView on iOS and
macOS, the system WebView on Android, WebKitGTK on Linux, WebView2 on Windows).

**Status: prototype.** The Linux desktop build has been compiled and run:
storage survives restarts, snapshots are written, and the database is restored
from its snapshot after the webview's storage is deleted. The iOS and Android
builds have not been run yet — they need a Mac with Xcode and the Android SDK
respectively (see below).

## Why a native shell

Scribe already works as a PWA. What the shell adds is storage the OS will not
reclaim. Inside a webview, IndexedDB and localStorage can be evicted; the
app's own data directory cannot. The shell moves everything Scribe must not
lose into that directory:

| Data | Web | Native shell |
|---|---|---|
| Database (PGlite) | IndexedDB | IndexedDB, plus a snapshot file restored when IndexedDB is empty |
| Drafts | localStorage | `scribe-storage.json` |
| Persisted root seed | localStorage | `scribe-storage.json` |
| Auth session | localStorage | `scribe-storage.json` |

The database still runs out of IndexedDB. A snapshot of the whole data
directory is written every 60 seconds if anything changed, when the app is
hidden, and when the database is closed. Snapshots are encrypted with the
account's storage key when encrypted storage is enabled, and written in
plaintext (with an integrity hash) when it is not — matching how the database
itself is stored.

## Layout

```
scribe-tauri/
  src-tauri/
    src/lib.rs            Rust entry point: registers the fs and store plugins
    tauri.conf.json       App name, identifier, window, build commands
    capabilities/         What the web bundle may ask the shell to do
    icons/                Generated from scribe-react/public/pwa-512x512.png
```

The web side lives in the existing packages:

- `tributary-client/src/snapshot.ts` — snapshot format, restore, scheduling
- `scribe-react-common/src/platform/` — the `Platform` abstraction (storage,
  snapshots, link base URL) and its web default
- `scribe-react/src/native/` — the Tauri implementation of `Platform`
- `scribe-react/src/db/persistence.ts` — `openPGlite()` ties them together

## Configuration

The native bundle is built with `vite build --mode tauri`, so Vite reads
`apps/scribe/scribe-react/.env.tauri` (and `.env.tauri.local`, which is
git-ignored):

```
VITE_API_URL=https://<project>.supabase.co/functions/v1
VITE_API_KEY=<anon key>
VITE_SUPABASE_PROJECT_URL=https://<project>.supabase.co
VITE_PUBLIC_APP_URL=https://<where the web app is hosted>/
```

`VITE_PUBLIC_APP_URL` is specific to the shell. Share links and password reset
links must point at the hosted web app, because the shell's own address
(`tauri://localhost`) means nothing outside the app.

Before publishing, change `identifier` in `src-tauri/tauri.conf.json` to a
reverse-domain name you control. It becomes the iOS bundle ID and the Android
application ID, and cannot be changed after release.

## Building

All commands run from the repository root after `npm install`.

Desktop (needs Rust, and on Linux the WebKitGTK development packages — see the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)):

```bash
npm run dev --workspace=scribe-tauri
```

```bash
npm run build --workspace=scribe-tauri
```

iOS (needs macOS with Xcode; run `ios:init` once to generate the Xcode
project):

```bash
npm run ios:init --workspace=scribe-tauri
```

```bash
npm run ios:dev --workspace=scribe-tauri
```

Android (needs the Android SDK and NDK; run `android:init` once):

```bash
npm run android:init --workspace=scribe-tauri
```

```bash
npm run android:dev --workspace=scribe-tauri
```

`make build-scribe-tauri-web` builds only the web bundle
(`scribe-react/dist-tauri`), which is useful for checking it without Rust.

## How the native bundle differs from the web build

- **No service worker.** The shell serves every asset from the app bundle.
- **React is bundled.** The web build loads React from esm.sh through an
  import map so plugins share the host's instance. The native bundle must
  start offline, so React is compiled in, and the import map points at
  generated shim modules (`/vendor/*.js`) that re-export the bundled copy.
  Plugins keep working unchanged.

## Known gaps

- **Mobile builds are untested.** In particular, whether a snapshot started
  when the app is backgrounded finishes before iOS suspends it.
- **Backups.** The app data directory is included in iCloud and Android
  backups by default. For accounts without encrypted storage that means the
  plaintext snapshot and the root seed are backed up too. Excluding them needs
  native configuration in the generated projects.
- **Root seed is not in the Keychain / Keystore.** It sits in
  `scribe-storage.json`, the same trust level as localStorage on the web.
- **Snapshots are whole-database.** Each one dumps and rewrites the entire
  data directory on the main thread. Fine for small libraries; large ones will
  want incremental storage.
- **Snapshot transfer may be slow off Apple platforms.** On Linux the
  webview logs "IPC custom protocol failed" and Tauri falls back to a
  message-passing channel that is less efficient for large binary payloads.
  Whether Android behaves the same is unchecked.
- **Memory is unchanged.** PGlite still holds the database in memory.
- **No deep links.** Share links open the web app, not the native app.
- **Content Security Policy is off** (`"csp": null`) so remote plugins load.
- **Postgres version changes.** A snapshot is a raw data directory, so it has
  the same compatibility limits as the IndexedDB copy across PGlite upgrades.
