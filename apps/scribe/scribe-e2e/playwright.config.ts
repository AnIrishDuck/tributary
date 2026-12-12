import { defineConfig, devices } from '@playwright/test'

// Chromium does not read HTTPS_PROXY by itself. Where outbound traffic must go
// through a proxy (cloud agent sessions), hand it over explicitly; the app
// loads React from esm.sh at runtime. Local stack traffic bypasses it.
const proxyServer = process.env.HTTPS_PROXY || process.env.https_proxy
const proxy = proxyServer ? { server: proxyServer, bypass: '127.0.0.1,localhost' } : undefined

export default defineConfig({
  testDir: './tests',
  // Brings the local Supabase stack + app up before the run and down after,
  // unless E2E_STACK=external (see README.md).
  globalSetup: './tests/global-setup.ts',
  timeout: 120_000,
  expect: { timeout: 30_000 },
  // Every test signs up its own user, so tests are independent; keep the
  // worker count modest because each one runs a full PGlite in the browser.
  fullyParallel: true,
  workers: 2,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    proxy,
    // Traces cost a lot of CPU; opt in with E2E_TRACE=1 when debugging.
    trace: process.env.E2E_TRACE ? 'retain-on-failure' : 'off',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
