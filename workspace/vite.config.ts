import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// Tauri expects a fixed dev port and does not clear the screen so Rust errors
// stay visible. The Tauri CLI drives this config via `beforeDevCommand`.
// Mirrors the Sing AI frontend config (react + tailwind), on a dedicated port
// so Workspace never collides with the Sing AI dev frontend (5173).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
  },
  clearScreen: false,
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    target: 'chrome105',
    minify: 'esbuild',
    sourcemap: false,
  },
})
