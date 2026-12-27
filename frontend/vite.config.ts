import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { inlineEntryCss } from '../workspace/scripts/inline-entry-css.mjs'
import { pythonRuntime } from '../workspace/scripts/python-runtime.mjs'

// Sing AI frontend build configuration.
// In development, API requests are proxied to the local Axum backend.
const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react(), tailwindcss(), inlineEntryCss(), pythonRuntime()],
  // Desktop regression tests import workspace modules; keep hooks and the test
  // renderer on one React instance despite the desktop's separate dependencies.
  resolve: {
    dedupe: ['react', 'react-dom', 'lucide-react', 'react-markdown'],
    alias: [
      // lucide-react's barrel re-exports ALL ~1400 icons as one eager module,
      // which becomes the app's single largest JS chunk. Resolve it to
      // src/lib/icons.ts, which re-exports only the icons this app uses via
      // direct per-icon paths (lucide-react/dist/esm/icons/*.mjs). Identical
      // component APIs; the browser only downloads the icons that are used.
      //
      // A RegExp anchored to the EXACT package name is required: a string
      // ind matches only as a literal prefix, and a bare string would also
      // rewrite the deeper lucide-react/dist/esm/icons/... specifiers used
      // by icons.ts itself.
      { find: /^lucide-react$/, replacement: path.resolve(__dirname, 'src/lib/icons.ts') },
    ],
  },
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'idb',
      'react-markdown',
      'remark-gfm',
      'remark-math',
      'rehype-katex',
      'katex',
    ],
  },
  server: {
    // The desktop regression suite imports the real Workspace tool bridge.
    // Permit its single raw worker asset only inside the test server.
    ...(process.env.VITEST ? { fs: { allow: [
      __dirname,
      path.resolve(__dirname, '../workspace/src/lib/pythonWorker.js'),
      path.resolve(__dirname, '../workspace/src/lib/pythonWorker.js?raw'),
    ] } } : {}),
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/health': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.ts',
    css: false,
    // The suite spins up 34 jsdom environments; under that load a heavy component
    // test can exceed the 5s default and fail intermittently (a different test
    // each run). A generous bound keeps the suite deterministic without hiding a
    // real hang.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Real-browser e2e lives in `e2e/` (plain Node + playwright-core); keep it
    // out of the jsdom unit-test run.
    exclude: ['node_modules/**', 'dist/**', 'e2e/**'],
  },
})
