// Isolated Vite config for Playwright e2e (Part 1). Runs a SEPARATE dev server
// on its own port that proxies /api to an isolated backend on 18080, so nothing
// touches the developer's live app (5173/8080) or the real database.
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 15175,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:18080', changeOrigin: true },
      '/health': { target: 'http://127.0.0.1:18080', changeOrigin: true },
    },
  },
  define: {
    // Force local-first chat in the e2e build (VITE_LOCAL_CHAT=1).
    'import.meta.env.VITE_LOCAL_CHAT': JSON.stringify('1'),
  },
})