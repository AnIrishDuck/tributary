import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Building fixture streams runs PGlite plus PBKDF2 key derivation.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
