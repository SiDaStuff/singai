// Temp env probe: cargo registry cache contents + network reachability to crates.io
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { get } from 'node:https'

const home = process.env.USERPROFILE || process.env.HOME || ''
const cache = join(home, '.cargo', 'registry', 'cache')
console.log('cache dir:', cache, existsSync(cache))
if (existsSync(cache)) {
  const walk = (d, depth = 0) => {
    if (depth > 4) return
    let entries
    try { entries = readdirSync(d) } catch { return }
    for (const e of entries) {
      const p = join(d, e)
      const isDir = existsSync(p)
      // print top-level vendor dirs for key crates
      if (depth === 0 && isDir) { console.log('  ' + e); continue }
      if (depth >= 1 && !isDir && /zip|quick-xml|lopdf|flate2|miniz_oxide|roxmltree/.test(e)) {
        console.log('    candidate:', p)
      }
      if (isDir) walk(p, depth + 1)
    }
  }
  walk(cache)
}

console.log('--- network probe crates.io ---')
get('https://index.crates.io/config.json', { timeout: 8000 }, (res) => {
  console.log('status:', res.statusCode)
  res.resume()
  res.on('end', () => process.exit(0))
}).on('error', (e) => { console.log('network error:', e.message); process.exit(0) })