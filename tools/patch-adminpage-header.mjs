// Patch workspace AdminPage sticky header for Android safe area (CRLF-safe)
import { readFileSync, writeFileSync } from 'node:fs'
const p = 'workspace/src/pages/AdminPage.tsx'
let s = readFileSync(p, 'utf8')
const lf = s.replace(/\r\n/g, '\n')
const search = '<header className="sticky top-0 z-10 border-b border-surface-2 bg-surface-0/90 px-6 py-3 backdrop-blur">'
const replace = '<header className="sticky top-0 z-10 border-b border-surface-2 bg-surface-0/90 px-6 py-3 pt-[max(var(--safe-top),0.75rem)] backdrop-blur">'
if (lf.includes(search)) {
  const next = lf.replace(search, replace)
  if (next !== lf) {
    writeFileSync(p, next.replace(/\n/g, '\r\n'))
    console.log('patched AdminPage header')
  } else console.log('no change')
} else console.log('header not found')