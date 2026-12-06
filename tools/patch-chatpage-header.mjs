// Patch workspace/src/pages/ChatPage.tsx mobile header (CRLF-safe)
import { readFileSync, writeFileSync } from 'node:fs'
const p = 'workspace/src/pages/ChatPage.tsx'
let s = readFileSync(p, 'utf8')
const lf = s.replace(/\r\n/g, '\n')
const search = '<header className="flex items-center gap-2 border-b border-surface-2 px-3 py-2 lg:hidden">'
const replace = '<header className="flex items-center gap-2 border-b border-surface-2 px-3 py-2 pt-[max(var(--safe-top),0.5rem)] lg:hidden">'
if (lf.includes(search)) {
  const next = lf.replace(search, replace)
  if (next !== lf) {
    writeFileSync(p, next.replace(/\n/g, '\r\n'))
    console.log('patched ChatPage.tsx header')
  } else console.log('no change')
} else console.log('header not found')