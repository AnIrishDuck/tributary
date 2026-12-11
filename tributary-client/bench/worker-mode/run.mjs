#!/usr/bin/env node
/**
 * Worker-mode benchmark runner.
 *
 *   node bench/worker-mode/run.mjs [--throttle 4] [--fs mem,idb,enc] [--modes main,stock,tributary] [--runs 3]
 *
 * Bundles the benchmark page with esbuild, then drives it in headless Chromium
 * via Playwright. Files are served through request interception — no server
 * is started.
 */
import { build } from 'esbuild'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
// Playwright may live in a global tools dir (NODE_PATH); require() honours that.
const { chromium } = require('playwright')
const pgliteDist = path.dirname(require.resolve('@electric-sql/pglite'))
const outdir = path.join(here, 'dist')

const args = Object.fromEntries(
  process.argv.slice(2).join(' ').split('--').filter(Boolean).map((s) => s.trim().split(/\s+/)),
)
const throttle = Number(args.throttle ?? 1)
const fsKinds = (args.fs ?? 'mem,enc').split(',')
const modes = (args.modes ?? 'main,stock,tributary').split(',')
const runs = Number(args.runs ?? 3)
const scale = Number(args.n ?? 1)

// PGlite locates its .wasm/.data via import.meta.url, so leave it unbundled
// and load it straight from node_modules/@electric-sql/pglite/dist.
const pgliteExternal = {
  name: 'pglite-external',
  setup(b) {
    b.onResolve({ filter: /^@electric-sql\/pglite(\/worker)?$/ }, (a) => ({
      path: a.path.endsWith('/worker') ? '/pglite/worker/index.js' : '/pglite/index.js',
      external: true,
    }))
  },
}

await build({
  entryPoints: ['page.ts', 'e2e-page.ts', 'worker-stock.ts', 'worker-tributary.ts'].map((f) => path.join(here, f)),
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  plugins: [pgliteExternal],
  external: ['crypto'], // node-only branch in hashUtils; never reached in a browser
  inject: [path.join(here, 'buffer-shim.js')],
  define: { 'process.env.TRIBUTARY_LOG_LEVEL': '"5"', 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  logLevel: 'error',
})

const ORIGIN = 'http://localhost:4173'
const TYPES = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.html': 'text/html', '.data': 'application/octet-stream' }

async function serve(route) {
  const url = new URL(route.request().url())
  let file
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><script type="module" src="/page.js"></script>' })
  }
  if (url.pathname.startsWith('/pglite/')) file = path.join(pgliteDist, url.pathname.slice('/pglite/'.length))
  else file = path.join(outdir, url.pathname)
  try {
    const bodyBuf = await readFile(file)
    await route.fulfill({ contentType: TYPES[path.extname(file)] ?? 'application/octet-stream', body: bodyBuf })
  } catch {
    await route.fulfill({ status: 404, body: 'not found' })
  }
}

const browser = await chromium.launch()

async function loadPage(context, query) {
  const page = await context.newPage()
  page.on('pageerror', (e) => console.error('  [pageerror]', e.message))
  if (throttle > 1) {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
    // Dedicated workers are separate CDP targets; throttle them too.
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
    cdp.on('Target.attachedToTarget', ({ sessionId }) => {
      cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle }, sessionId).catch(() => {})
    })
  }
  await page.goto(`${ORIGIN}/?${new URLSearchParams(query)}`)
  const result = await page.waitForFunction(() => window.__result, null, { timeout: 600_000 }).then((h) => h.jsonValue())
  await page.close()
  if (result.error) throw new Error(result.error)
  return result
}

const all = []
for (const fs of fsKinds) {
  for (const mode of modes) {
    for (let run = 0; run < runs; run++) {
      const context = await browser.newContext()
      await context.route('**/*', serve)
      try {
        const full = await loadPage(context, { mode, fs, n: scale })
        let warm = null
        if (fs !== 'mem') {
          // Fresh origin storage: seed a bulk data dir, then reopen it cold.
          const ctx2 = await browser.newContext()
          await ctx2.route('**/*', serve)
          await loadPage(ctx2, { mode, fs, phase: 'seed', n: scale })
          warm = await loadPage(ctx2, { mode, fs, phase: 'warm', n: scale })
          await ctx2.close()
        }
        all.push({ fs, mode, run, full, warm })
        console.error(`done fs=${fs} mode=${mode} run=${run}`)
      } catch (e) {
        console.error(`FAILED fs=${fs} mode=${mode} run=${run}: ${e.message}`)
        all.push({ fs, mode, run, error: e.message })
      } finally {
        await context.close()
      }
    }
  }
}
await browser.close()

// ── Report: median across runs ───────────────────────────────────────────
const median = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null }
const metrics = [
  ['cold start → first query (ms)', (r) => r.full.startup.ms],
  ['  main thread frozen (ms)', (r) => r.full.startup.blockedMs],
  ['warm start → first query (ms)', (r) => r.warm?.startup.ms],
  ['  main thread frozen (ms)', (r) => r.warm?.startup.blockedMs],
  ['SELECT 1 p50 (ms)', (r) => r.full.rawSelect1.p50],
  ['  cross-thread messages sent per call', (r) => r.full.rawSelect1.msgsPerOp],
  ['stream read p50 (ms)', (r) => r.full.streamRead.p50],
  ['  cross-thread messages sent per call', (r) => r.full.streamRead.msgsPerOp],
  ['stream read p95 (ms)', (r) => r.full.streamRead.p95],
  ['25 concurrent reads p50 (ms)', (r) => r.full.screenLoad25.p50],
  ['read all notes, ~400 KB, p50 (ms)', (r) => r.full.bigRead.p50],
  ['  longest main-thread freeze (ms)', (r) => r.full.bigRead.longestMs],
  ['5 MB result p50 (ms)', (r) => r.full.hugeRead.p50],
  ['  longest main-thread freeze (ms)', (r) => r.full.hugeRead.longestMs],
  ['stream write p50 (ms)', (r) => r.full.streamWrite.p50],
  ['stream write p95 (ms)', (r) => r.full.streamWrite.p95],
  ['  longest main-thread freeze (ms)', (r) => r.full.streamWrite.longestMs],
  ['1000-blob replay transaction driven from the tab (ms)', (r) => r.full.replayTx.ms],
  ['  longest main-thread freeze (ms)', (r) => r.full.replayTx.longestMs],
  ['stream.sync() of 201 blobs (ms)', (r) => r.full.syncReplay.workerMs ?? r.full.syncReplay.ms],
  ['  longest main-thread freeze (ms)', (r) => r.full.syncReplay.longestMs],
]
let report = `# PGlite worker-mode benchmark\n\nCPU throttle: ${throttle}x · runs: ${runs} (median) · scale: ${scale}\n`
for (const fs of fsKinds) {
  report += `\n## storage: ${fs}\n\n| metric | ${modes.join(' | ')} |\n|---|${modes.map(() => '---:').join('|')}|\n`
  for (const [label, get] of metrics) {
    const cells = modes.map((mode) => {
      const rs = all.filter((r) => r.fs === fs && r.mode === mode && !r.error)
      const v = median(rs.map((r) => { try { return get(r) } catch { return null } }))
      return v == null ? '–' : String(v)
    })
    if (cells.every((c) => c === '–')) continue
    report += `| ${label} | ${cells.join(' | ')} |\n`
  }
}
if (runs === 0) process.exit(0) // build only
await mkdir(path.join(here, 'results'), { recursive: true })
const tag = `throttle${throttle}`
await writeFile(path.join(here, 'results', `${tag}.json`), JSON.stringify(all, null, 2))
await writeFile(path.join(here, 'results', `${tag}.md`), report)
console.log(report)
