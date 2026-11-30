import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vitest/config'

// Sing AI frontend build configuration.
// In development, API requests are proxied to the local Axum backend.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Desktop regression tests import workspace modules; keep hooks and the test
  // renderer on one React instance despite the desktop's separate dependencies.
  resolve: { dedupe: ['react', 'react-dom', 'lucide-react'] },
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'lucide-react',
      'idb',
      'react-markdown',
      'remark-gfm',
      'remark-math',
      'rehype-katex',
      'katex',
    ],
  },
  server: {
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