// Polyfill Buffer for browser compatibility
import { Buffer } from 'buffer'
window.Buffer = Buffer

import React from 'react'
import ReactDOM from 'react-dom/client'
import './index.css'

/**
 * Whether the page is running inside the Tauri native shell (which injects
 * this global into its webview).
 */
function isTauri(): boolean {
  return '__TAURI_INTERNALS__' in window
}

async function main() {
  // The native build ships React inside the bundle and exposes it to
  // dynamically-loaded plugins through local shim modules (see
  // vite.config.ts). The web build loads React from the import map instead.
  if (import.meta.env.MODE === 'tauri') {
    await import('./native/sharedModules')
  }

  // Install the native platform before the App module is imported: App reads
  // platform storage (auth session, root seed) as soon as it loads.
  if (isTauri()) {
    try {
      const { installTauriPlatform } = await import('./native/tauri')
      await installTauriPlatform()
    } catch (err) {
      // Fall back to browser storage so the app still starts; data is then
      // only as durable as the webview's own storage.
      console.error('[main] failed to install native platform, using browser storage:', err)
    }
  }

  const { default: App } = await import('./App')

  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
}

void main()
