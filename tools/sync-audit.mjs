// Temporary audit helper: compare frontend/src vs workspace/src and the
// backend Cargo.lock for available parsing crates. Not part of the app.
import { readdirSync, statSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'

const list = (dir) => {
  const out = []
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(p)
    }
  }
  walk(dir)
  return out
}

const web = list('frontend/src').map((p) => relative('frontend/src', p))
const ws = list('workspace/src').map((p) => relative('workspace/src', p))
const shared = web.filter((f) => ws.includes(f))
console.log('--- Shared files with differing hashes ---')
for (const f of shared.sort()) {
  const w = readFileSync(join('frontend/src', f))
  const s = readFileSync(join('workspace/src', f))
  if (createHash('sha256').update(w).digest('hex') !== createHash('sha256').update(s).digest('hex')) {
    console.log(f)
  }
}
console.log('--- Workspace-only files ---')
for (const f of ws.filter((x) => !web.includes(x)).sort()) console.log(f)
console.log('--- Web-only files ---')
for (const f of web.filter((x) => !ws.includes(x)).sort()) console.log(f)

console.log('--- Cargo.lock parsing-related crates ---')
const lock = readFileSync('backend/Cargo.lock', 'utf8')
const names = ['zip', 'quick-xml', 'flate2', 'lopdf', 'roxmltree', 'miniz_oxide', 'zstd', 'unrar']
for (const n of names) {
  const re = new RegExp(`name = "${n}"`)
  console.log(n, re.test(lock) ? 'PRESENT' : 'absent')
}