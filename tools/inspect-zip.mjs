// Inspect zip 2.6.1 write API for finish/into_inner semantics
import { readFileSync, readdirSync } from 'node:fs'

const base = process.env.USERPROFILE + '\\.cargo\\registry\\src\\index.crates.io-1949cf8c6b5b557f\\zip-2.6.1\\src'
const files = readdirSync(base)
console.log('files:', files.join(', '))
for (const f of ['write.rs', 'zip_writer.rs']) {
  const p = base + '\\' + f
  try {
    const txt = readFileSync(p, 'utf8')
    for (const line of txt.split('\n')) {
      if (/pub fn (finish|into_inner)|fn finish|fn into_inner/.test(line)) {
        console.log(f, '::', line.trim())
      }
    }
  } catch { /* skip */ }
}