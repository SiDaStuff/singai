import { createReadStream, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

// Copy exact package bytes. Passing the classic loader or Emscripten script
// through Vite's module transformer breaks importScripts in a WebView.
export function pythonRuntime() {
  const files = new Map()
  return {
    name: 'sing-python-runtime',
    configResolved(config) {
      const require = createRequire(resolve(config.root, 'package.json'))
      for (const file of ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']) {
        files.set(`runtime/python/${file}`, require.resolve(`pyodide/${file}`))
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = files.get(req.url?.slice(1))
        if (!path) return next()
        res.setHeader('Content-Type', 'application/octet-stream')
        createReadStream(path).on('error', next).pipe(res)
      })
    },
    generateBundle() {
      for (const [fileName, path] of files) this.emitFile({ type: 'asset', fileName, source: readFileSync(path) })
    },
  }
}
