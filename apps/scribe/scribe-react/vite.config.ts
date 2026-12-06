import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { createRequire } from 'node:module'

// React is loaded from esm.sh via import map (see index.html) so that
// dynamically-loaded plugins share the exact same React instance as the host.
// Plugins are ES modules that externalize react in their builds and rely on
// the browser's import map for resolution.
const REACT_ESM = 'https://esm.sh/react@18.3.1'
const REACT_EXTERNALS = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']

// ── Native (Tauri) build ────────────────────────────────────────────────
//
// `vite build --mode tauri` produces the bundle that ships inside the native
// shell. It differs from the web build in two ways:
//
//   1. No service worker. The shell serves every asset from the app bundle,
//      and service workers are unavailable on its custom URL scheme anyway.
//
//   2. React is bundled instead of loaded from esm.sh, so the app starts
//      without a network connection. Plugins still import `react` as a bare
//      specifier, so the import map is rewritten to point at small generated
//      shim modules that re-export the bundled copy (registered on
//      globalThis by src/native/sharedModules.ts).

const SHARED_MODULES_GLOBAL = '__SCRIBE_SHARED_MODULES__'

function shimFileName(specifier: string): string {
  return `vendor/${specifier.replace(/\//g, '-')}.js`
}

/** Source of an ES module that re-exports a module registered on globalThis. */
function sharedModuleShim(specifier: string): string {
  const require = createRequire(import.meta.url)
  const names = Object.keys(require(specifier)).filter(
    (name) => name !== 'default' && /^[A-Za-z_$][\w$]*$/.test(name)
  )
  return [
    `const ns = globalThis.${SHARED_MODULES_GLOBAL}[${JSON.stringify(specifier)}];`,
    `const m = ns.default ?? ns;`,
    `export default m;`,
    ...names.map((name) => `export const ${name} = m.${name};`),
    '',
  ].join('\n')
}

function localReactImportMap(): Plugin {
  return {
    name: 'scribe-local-react-import-map',
    transformIndexHtml(html) {
      const rewritten = html.replace(
        /<script type="importmap">[\s\S]*?<\/script>/,
        () => {
          const imports = Object.fromEntries(
            REACT_EXTERNALS.map((specifier) => [specifier, `/${shimFileName(specifier)}`])
          )
          return `<script type="importmap">\n${JSON.stringify({ imports }, null, 2)}\n</script>`
        }
      )
      if (rewritten === html) {
        throw new Error('index.html has no import map to rewrite for the native build')
      }
      return rewritten
    },
    generateBundle() {
      for (const specifier of REACT_EXTERNALS) {
        this.emitFile({
          type: 'asset',
          fileName: shimFileName(specifier),
          source: sharedModuleShim(specifier),
        })
      }
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const native = mode === 'tauri'

  return {
    plugins: [
      react(),
      native && localReactImportMap(),
      !native && VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
        workbox: {
          // Precache all build assets including PGlite WASM files
          globPatterns: ['**/*.{js,css,html,svg,png,wasm,data}'],
          // Increase max file size for PGlite WASM/data files
          maximumFileSizeToCacheInBytes: 15 * 1024 * 1024,
        },
        manifest: {
          name: 'Scribe - Encrypted Document Editor',
          short_name: 'Scribe',
          description: 'End-to-end encrypted document editor with local-first storage',
          theme_color: '#2563eb',
          background_color: '#f9fafb',
          display: 'standalone',
          orientation: 'any',
          start_url: '/',
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
            },
            {
              src: 'pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
      }),
    ],
    define: {
      // This is needed for test environment to work properly
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || 'development'),
    },
    resolve: {
      alias: {
        // Polyfill Buffer for browser compatibility
        buffer: 'buffer/',
        // Point react imports to esm.sh so the host uses the same instance
        // the browser import map provides to plugins.
        // (The native build bundles react instead — see above.)
        ...(native ? {} : {
          'react/jsx-runtime': `${REACT_ESM}/jsx-runtime`,
          'react-dom/client': 'https://esm.sh/react-dom@18.3.1/client',
          'react-dom': 'https://esm.sh/react-dom@18.3.1',
          'react': REACT_ESM,
        }),
      }
    },
    build: {
      rollupOptions: {
        // Leave react as bare imports — resolved by the import map at runtime
        external: native ? [] : REACT_EXTERNALS,
      },
    },
    server: {
      // Bind to all interfaces for external access
      // Security: All key material stays in URL hash (client-side only)
      host: '0.0.0.0',
      port: 3000
    },
    worker: {
      format: 'es',
    },
    optimizeDeps: {
      // Exclude PGlite from optimization to prevent WASM loading issues
      exclude: ['@electric-sql/pglite'],
      // Force include buffer polyfill
      include: ['buffer'],
      esbuildOptions: {
        // Prevent esbuild from bundling react into pre-bundled deps (e.g.
        // react-router).  Left as bare imports, they're resolved by the
        // resolve.alias in dev and the import map in production.
        plugins: [{
          name: 'externalize-react',
          setup(build) {
            build.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
              path: args.path,
              external: true,
            }))
          },
        }],
      },
    }
  }
})
