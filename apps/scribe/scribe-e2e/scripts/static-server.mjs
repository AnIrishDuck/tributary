#!/usr/bin/env node
// Serves built scribe-react bundles the way production (vercel.json) does:
// SPA fallback to index.html plus the cross-origin isolation headers, so the
// end-to-end tests catch anything those headers break.
//
// It can hold several builds of the app at once and "deploy" one of them per
// browser: a request carrying the cookie `scribe-e2e-build=<name>` is served
// from that build, any other request from the first one. Setting the cookie
// on a browser context is therefore a deploy as that browser sees it: tabs
// that are already open keep running the code they loaded, and every page
// load after it gets the other build. Tests in other contexts are unaffected.
//
// Usage: node static-server.mjs <port> <name>=<dist-dir> [<name>=<dist-dir> ...]
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

export const BUILD_COOKIE = 'scribe-e2e-build'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
}

// Keep in sync with apps/scribe/scribe-react/vercel.json.
const HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  // No validators are sent, so make it explicit that nothing may be reused
  // without asking: a deploy has to be visible on the very next page load.
  'Cache-Control': 'no-cache',
}

function isFile(file) {
  return fs.existsSync(file) && fs.statSync(file).isFile()
}

function selectedBuild(req, builds) {
  const match = /(?:^|;\s*)scribe-e2e-build=([^;]+)/.exec(req.headers.cookie ?? '')
  return (match && builds.has(match[1]) ? match[1] : null) ?? builds.keys().next().value
}

function serve(port, builds) {
  http
    .createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
      const selected = selectedBuild(req, builds)
      // The deployed build first. Content-hashed assets of the other builds
      // stay reachable, as they do on a CDN after a deploy, so a tab still
      // running an older build can keep lazy-loading its own chunks.
      const roots = [builds.get(selected), ...[...builds.values()].filter((r) => r !== builds.get(selected))]
      let file = null
      for (const root of urlPath.startsWith('/assets/') ? roots : roots.slice(0, 1)) {
        const candidate = path.join(root, urlPath)
        if (candidate.startsWith(root + path.sep) && isFile(candidate)) {
          file = candidate
          break
        }
      }
      file ??= path.join(roots[0], 'index.html')
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        'X-Scribe-E2E-Build': selected,
        ...HEADERS,
      })
      fs.createReadStream(file).pipe(res)
    })
    .listen(port, '127.0.0.1', () => {
      console.log(`serving ${[...builds].map(([name, dir]) => `${name}=${dir}`).join(', ')} on http://127.0.0.1:${port}`)
    })
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const port = Number(process.argv[2])
  const builds = new Map(process.argv.slice(3).map((arg) => {
    const eq = arg.indexOf('=')
    return [arg.slice(0, eq), path.resolve(arg.slice(eq + 1))]
  }))
  if (!port || builds.size === 0) {
    console.error('usage: static-server.mjs <port> <name>=<dist-dir> [<name>=<dist-dir> ...]')
    process.exit(2)
  }
  serve(port, builds)
}
