# Worker-mode benchmark and browser tests

Runs the real `TributaryClient` code against a `FakeServer` in headless
Chromium, hosted three ways:

| mode | what it is |
|---|---|
| `main` | PGlite and the client on the main thread (how scribe-react used to run) |
| `stock` | client on the main thread, PGlite in `PGliteWorker` from `@electric-sql/pglite/worker` |
| `tributary` | worker mode (`src/worker`): client, crypto and sync all in the worker |

Run from `tributary-client/`. No server is started; files are served through
Playwright request interception.

```bash
node bench/worker-mode/run.mjs --runs 3 --fs mem,enc
```

```bash
node bench/worker-mode/e2e.mjs
```

`run.mjs` options: `--modes main,stock,tributary`, `--fs mem,idb,enc`,
`--runs N`, `--throttle N`. Results land in `results/throttle<N>.{md,json}`.

`e2e.mjs` opens several tabs on one encrypted database and checks sharing,
cross-tab transactions, rollback when a tab dies mid-transaction, leader
hand-over, that a write made right before a clean close is persisted, and
ending a session: `shutdownAll()` and `destroy()` with another tab open, and a
destroy that was interrupted.

If Playwright is installed outside the repo, point `NODE_PATH` at it.

## Reading the results

- "main thread frozen" / "longest freeze" come from a 4 ms timer chain on the
  page; a gap means the UI could not have painted or handled input.
- In `tributary` mode the sync replay runs entirely in the worker; the time
  shown is measured there around `stream.sync()` itself (the page-side figure
  in the JSON also includes starting a second database for the replay).
- The "replay transaction driven from the tab" row has no `tributary` entry:
  worker mode never drives a sync from the tab.
- `--throttle` only slows the **main thread**; CDP CPU throttling did not take
  effect on dedicated workers. Throttled runs therefore flatter both worker
  modes and are not a fair phone emulation.
