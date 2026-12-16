#!/usr/bin/env node
// Brings a complete, throwaway tributary backend + scribe-react app up and
// down for end-to-end tests. Everything lives under .stack/ (gitignored) and
// in Docker containers named after the "tributary-e2e" project id. Nothing
// here talks to a hosted Supabase project.
//
//   node scripts/stack.mjs up      # start everything, write .stack/env.json
//   node scripts/stack.mjs down    # stop everything this script started
//   node scripts/stack.mjs app     # rebuild and restart only the app
//   node scripts/stack.mjs status  # print .stack/env.json if the stack is up
//
// `up` does, in order:
//   1. Start the Docker daemon if none is running and we are allowed to
//      (cloud sessions have dockerd installed but not running).
//   2. Build tributary-client and scribe-data (scribe-react imports their dist).
//   3. Assemble a Supabase project in .stack/project/: the e2e config, the
//      repo's migrations, and the edge functions bundled into self-contained
//      files. Bundling happens on the host because containers in cloud
//      sessions have no outbound network, so the edge runtime can't fetch the
//      functions' esm.sh / jsr imports itself.
//   4. `supabase start` (migrations apply on a fresh database), seed the
//      storage bucket, then `supabase functions serve`.
//   5. Build scribe-react against the local stack, twice (the app as it is,
//      and a "future release" for the upgrade tests), and serve both with the
//      production headers.
//
// Long-running children (dockerd, functions serve, the static server) are
// spawned detached and tracked with pid files in .stack/, so `down` can stop
// them from a different process.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = path.resolve(PKG, '../../..')
const STACK = path.join(PKG, '.stack')
const PROJECT = path.join(STACK, 'project')
const ENV_FILE = path.join(STACK, 'env.json')

// Must match stack/config.jsonc.
export const APP_PORT = 55300
const API_URL = 'http://127.0.0.1:55321'

const FUNCTIONS = ['stream', 'blob']
const EXCLUDED_SERVICES = ['studio', 'imgproxy', 'logflare', 'vector', 'realtime', 'supavisor', 'postgres-meta']

const BASE_ENV = { ...process.env, DO_NOT_TRACK: '1', SUPABASE_TELEMETRY_DISABLED: '1' }

function log(msg) {
  console.log(`[e2e-stack] ${msg}`)
}

function bin(name) {
  for (const dir of [path.join(PKG, 'node_modules/.bin'), path.join(ROOT, 'node_modules/.bin')]) {
    const p = path.join(dir, name)
    if (fs.existsSync(p)) return p
  }
  throw new Error(`${name} not found; run \`npm ci\` in ${path.relative(ROOT, PKG)}`)
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: opts.capture ? 'pipe' : 'inherit', encoding: 'utf8', env: BASE_ENV, ...opts })
  if (res.status !== 0 && !opts.allowFail) {
    const out = opts.capture ? `\n${res.stdout}\n${res.stderr}` : ''
    throw new Error(`\`${path.basename(cmd)} ${args.join(' ')}\` exited with ${res.status}${out}`)
  }
  return res
}

const supabase = (args, opts) => run(bin('supabase'), [...args, '--workdir', PROJECT], opts)

function spawnDetached(name, cmd, args, opts = {}) {
  const logFile = path.join(STACK, `${name}.log`)
  const fd = fs.openSync(logFile, 'a')
  const child = spawn(cmd, args, { detached: true, stdio: ['ignore', fd, fd], env: BASE_ENV, ...opts })
  child.unref()
  fs.writeFileSync(path.join(STACK, `${name}.pid`), String(child.pid))
  log(`started ${name} (pid ${child.pid}, log ${path.relative(ROOT, logFile)})`)
  return child.pid
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function stopDetached(name, timeoutMs = 30_000) {
  const pidFile = path.join(STACK, `${name}.pid`)
  if (!fs.existsSync(pidFile)) return
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  if (alive(pid)) {
    log(`stopping ${name} (pid ${pid})`)
    // SIGTERM, never SIGKILL first: `supabase functions serve` and dockerd
    // both clean up after themselves on SIGTERM.
    process.kill(pid, 'SIGTERM')
    const deadline = Date.now() + timeoutMs
    while (alive(pid) && Date.now() < deadline) await sleep(250)
    if (alive(pid)) {
      log(`${name} did not exit after ${timeoutMs}ms; sending SIGKILL`)
      process.kill(pid, 'SIGKILL')
    }
  }
  fs.rmSync(pidFile, { force: true })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(what, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      if (await check()) return
    } catch (err) {
      lastError = err
    }
    await sleep(500)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}${lastError ? `: ${lastError.message}` : ''}`)
}

const dockerReady = () => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0

async function ensureDocker() {
  if (dockerReady()) return
  const dockerd = spawnSync('sh', ['-c', 'command -v dockerd'], { encoding: 'utf8' }).stdout.trim()
  if (!dockerd || process.getuid?.() !== 0) {
    throw new Error('Docker is not running and this script cannot start it (needs dockerd and root). Start Docker and retry.')
  }
  spawnDetached('dockerd', dockerd, [])
  await waitFor('the Docker daemon', dockerReady, 60_000)
}

function buildDependencies() {
  if (process.env.E2E_SKIP_BUILD) {
    log('E2E_SKIP_BUILD set; not rebuilding tributary-client / scribe-data')
    return
  }
  for (const ws of ['tributary-client', 'scribe-data']) {
    log(`building ${ws}`)
    run('npm', ['run', 'build', `--workspace=${ws}`], { cwd: ROOT })
  }
}

function assembleProject() {
  fs.rmSync(PROJECT, { recursive: true, force: true })
  const sb = path.join(PROJECT, 'supabase')
  fs.mkdirSync(path.join(sb, 'functions'), { recursive: true })
  fs.copyFileSync(path.join(PKG, 'stack/config.jsonc'), path.join(sb, 'config.jsonc'))
  fs.cpSync(path.join(ROOT, 'supabase/migrations'), path.join(sb, 'migrations'), {
    recursive: true,
    filter: (src) => fs.statSync(src).isDirectory() || src.endsWith('.sql'),
  })

  const src = path.join(ROOT, 'supabase/functions')
  for (const fn of FUNCTIONS) {
    log(`bundling edge function ${fn}`)
    const out = path.join(sb, 'functions', fn)
    fs.mkdirSync(out, { recursive: true })
    run(bin('deno'), [
      'bundle', '--quiet', '--no-lock', '--config', path.join(src, 'deno.json'), '--platform', 'deno',
      '-o', path.join(out, 'index.ts'), path.join(src, fn, 'index.ts'),
    ])
    // The bundles import node: built-ins, which makes the edge runtime resolve
    // @types/node. "manual" tells it to use the copy below instead of npm.
    fs.writeFileSync(path.join(out, 'deno.json'), JSON.stringify({ nodeModulesDir: 'manual' }) + '\n')
  }
  const typesNode = path.dirname(fileURLToPath(import.meta.resolve('@types/node/package.json')))
  fs.cpSync(typesNode, path.join(sb, 'functions/node_modules/@types/node'), { recursive: true, dereference: true })
}

function stackStatus() {
  const res = supabase(['status', '-o', 'json'], { capture: true })
  return JSON.parse(res.stdout.slice(res.stdout.indexOf('{')))
}

async function startFunctions(anonKey) {
  spawnDetached('functions', bin('supabase'), ['functions', 'serve', '--workdir', PROJECT])
  for (const fn of FUNCTIONS) {
    await waitFor(`edge function ${fn}`, async () => {
      const res = await fetch(`${API_URL}/functions/v1/${fn}/health`, { headers: { Authorization: `Bearer ${anonKey}` } })
      return res.ok
    }, 120_000)
  }
  log('edge functions healthy')
}

// The builds the app server holds. `current` is the app as it is in the repo
// and what a browser gets by default; `future` is the same app plus what a
// later release might add (see future/vite.config.ts). A test deploys the
// future build to one browser context with a cookie (see static-server.mjs).
const BUILDS = [
  { name: 'current', args: [] },
  { name: 'future', args: ['--config', path.join(PKG, 'future/vite.config.ts')] },
]

async function startApp(anonKey) {
  const served = []
  for (const { name, args } of BUILDS) {
    const dist = path.join(STACK, 'app', name)
    log(`building scribe-react (${name}) against the local stack`)
    run(bin('vite'), ['build', ...args, '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], {
      cwd: path.join(ROOT, 'apps/scribe/scribe-react'),
      env: {
        ...BASE_ENV,
        VITE_API_URL: `${API_URL}/functions/v1`,
        VITE_API_KEY: anonKey,
        VITE_SUPABASE_PROJECT_URL: API_URL,
      },
    })
    served.push(`${name}=${dist}`)
  }
  spawnDetached('app', process.execPath, [path.join(PKG, 'scripts/static-server.mjs'), String(APP_PORT), ...served])
  const appUrl = `http://127.0.0.1:${APP_PORT}/`
  await waitFor('the app server', async () => (await fetch(appUrl)).ok, 30_000)
  return appUrl
}

/** Rebuilds and restarts only the app, against a stack that is already up. */
export async function restartApp() {
  const env = readEnv()
  await stopDetached('app')
  fs.rmSync(path.join(STACK, 'app'), { recursive: true, force: true })
  buildDependencies()
  await startApp(env.anonKey)
  log('app rebuilt and restarted')
}

export async function up() {
  const t0 = Date.now()
  fs.mkdirSync(STACK, { recursive: true })
  fs.rmSync(ENV_FILE, { force: true })
  await ensureDocker()
  buildDependencies()
  assembleProject()

  log('starting supabase (the first run pulls images; later runs reuse them)')
  supabase(['start', '-x', EXCLUDED_SERVICES.join(',')])
  supabase(['seed', 'buckets'], { capture: true })
  const status = stackStatus()

  await startFunctions(status.ANON_KEY)
  const appUrl = await startApp(status.ANON_KEY)

  const env = {
    apiUrl: status.API_URL,
    functionsUrl: status.FUNCTIONS_URL,
    dbUrl: status.DB_URL,
    mailpitUrl: status.MAILPIT_URL,
    anonKey: status.ANON_KEY,
    serviceRoleKey: status.SERVICE_ROLE_KEY,
    appUrl,
  }
  fs.writeFileSync(ENV_FILE, JSON.stringify(env, null, 2) + '\n')
  log(`stack up in ${((Date.now() - t0) / 1000).toFixed(0)}s; app at ${appUrl}`)
  return env
}

export async function down() {
  if (!fs.existsSync(STACK)) return
  fs.rmSync(ENV_FILE, { force: true })
  await stopDetached('app')
  await stopDetached('functions')
  if (fs.existsSync(path.join(PROJECT, 'supabase')) && dockerReady()) {
    log('stopping supabase')
    supabase(['stop', '--no-backup'], { allowFail: true })
  }
  // Only stops dockerd if this script started it.
  await stopDetached('dockerd', 60_000)
  log('stack down')
}

export function readEnv() {
  if (!fs.existsSync(ENV_FILE)) {
    throw new Error(`${path.relative(ROOT, ENV_FILE)} not found: the e2e stack is not up`)
  }
  return JSON.parse(fs.readFileSync(ENV_FILE, 'utf8'))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2]
  try {
    if (cmd === 'up') await up()
    else if (cmd === 'down') await down()
    else if (cmd === 'app') await restartApp()
    else if (cmd === 'status') console.log(JSON.stringify(readEnv(), null, 2))
    else {
      console.error('usage: stack.mjs up|down|app|status')
      process.exit(2)
    }
  } catch (err) {
    console.error(`[e2e-stack] ${err.message}`)
    process.exit(1)
  }
}
