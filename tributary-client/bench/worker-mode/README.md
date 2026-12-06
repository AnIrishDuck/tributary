# PGlite worker-mode benchmark

Compares four ways of hosting PGlite, driving the real `TributaryClient` /
`TributaryStream` code against a `FakeServer` in headless Chromium:

| mode | what it is |
|---|---|
| `main` | PGlite on the main thread (what scribe-react ships today) |
| `stock` | `PGliteWorker` from `@electric-sql/pglite/worker` |
| `direct` | prototype bridge in this directory: one `postMessage` per API call |
| `batch` | `direct`, plus non-interactive transactions sent as a single message |

Run from `tributary-client/` (no server is started; files are served by
Playwright request interception):

```bash
node bench/worker-mode/run.mjs --runs 3 --fs mem,enc
```

Options: `--modes main,stock,direct,batch`, `--fs mem,idb,enc`, `--runs N`,
`--throttle N`. Results land in `results/throttle<N>.{md,json}`.

## Caveats

- `--throttle` only slows the **main thread**. The attempt to apply CDP CPU
  throttling to dedicated workers did not take effect, so `results/throttle4.md`
  flatters every worker mode and is not a fair phone emulation. Use
  `results/throttle1.md` for comparisons between modes.
- `batch` mode emulates batching in the benchmark page (reads and the
  replay-shaped transaction). `stream.sync()` and `stream.exec()` still use the
  interactive transaction path in every mode.
- `directWorker*.ts` is a prototype: no multi-tab coordination, no tests, and
  only the `query` / `exec` / `transaction` subset of `PGliteInterface`.
- The seed step for warm-start runs opens the database without
  `relaxedDurability`; with it, `close()` straight after writes lost data.
