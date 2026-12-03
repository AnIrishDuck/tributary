import { defineConfig } from 'vite'

// Builds tests/browser/ (the storage harness) into dist-browser-test/.
// See tests/browser/run.mjs.
export default defineConfig({
  root: 'tests/browser',
  base: './',
  resolve: {
    alias: { buffer: 'buffer/' },
  },
  build: {
    outDir: '../../dist-browser-test',
    emptyOutDir: true,
    target: 'esnext',
    minify: false,
  },
  worker: { format: 'es' },
})
