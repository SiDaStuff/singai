import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// Retain the native frame and media policy in every installer. Only the API
// and image origins change from the broad development defaults.
export function releaseCsp(api = 'https://alpha.singdevelopments.com') {
  const { protocol, origin } = new URL(api)
  if (!['http:', 'https:'].includes(protocol)) throw new Error('Expected an HTTP(S) API origin')
  const config = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
  const directives = config.app.security.csp.split(';').map(part => part.trim())
  return directives.map(part => {
    if (part.startsWith('img-src ')) return `img-src 'self' data: blob: ${origin}`
    if (part.startsWith('connect-src ')) return `connect-src 'self' http://127.0.0.1:8080 http://localhost:8080 ${origin} https://cdn.jsdelivr.net ws://127.0.0.1:1420`
    return part
  }).join('; ')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--write') {
  const csp = releaseCsp(process.env.VITE_API_BASE_URL || undefined)
  writeFileSync('tauri.override.json', JSON.stringify({ app: { security: { csp } } }, null, 2))
}
