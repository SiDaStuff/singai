import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

// Tauri expects a fixed dev port and does not clear the screen so Rust errors
// stay visible. The Tauri CLI drives this config via `beforeDevCommand`.
// Mirrors the Sing AI frontend config (react + tailwind), on a dedicated port
// so Workspace never collides with the Sing AI dev frontend (5173).
const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      // lucide-react's barrel re-exports ALL ~1400 icons as one eager module,
      // which became the app's single largest JS chunk (568 kB min / 168 kB
      // gzip before this change). Resolve it to src/lib/icons.ts, which
      // re-exports only the ~62 icons this app uses via direct per-icon paths
      // (lucide-react/dist/esm/icons/*.js). Identical component APIs; the
      // browser only downloads the icons that are actually referenced.
      //
      // A RegExp anchored to the EXACT package name is required: a string
      // `find` matches only as a literal prefix, and a bare string would also
      // rewrite the deeper `lucide-react/dist/esm/icons/...` specifiers used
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
      '@tauri-apps/api/core',
    ],
  },
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  clearScreen: false,
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    target: 'chrome105',
    minify: 'esbuild',
    sourcemap: false,
  },
})
