// Apply Android safe-area classes to the Sidebar + mobile header (CRLF-safe).
// Workspace-only changes (frontend does not have the Android issue, and the
// sync task will NOT copy these back).
import { readFileSync, writeFileSync } from 'node:fs'

const patch = (p, pairs) => {
  let s = readFileSync(p, 'utf8')
  const orig = s
  const lf = s.replace(/\r\n/g, '\n')
  for (const [search, replace] of pairs) {
    if (!lf.includes(search)) {
      console.log('MISS:', p, JSON.stringify(search.slice(0, 60)))
      continue
    }
    const next = lf.replace(search, replace)
    if (next === lf) console.log('NOCHANGE:', p, JSON.stringify(search.slice(0, 60)))
    else console.log('OK:', p, JSON.stringify(search.slice(0, 60)))
    s = next
  }
  if (s.replace(/\r\n/g, '\n') !== lf) {
    writeFileSync(p, s.replace(/\n/g, '\r\n'))
  }
}

// sidebar: add top safe-area padding to the fixed aside.
patch('workspace/src/components/Sidebar.tsx', [
  [
    'className={`fixed inset-y-0 left-0 z-40 flex w-72 flex-col bg-surface-1 transition-transform duration-200 lg:static lg:translate-x-0 ${',
    'className={`fixed inset-y-0 left-0 z-40 flex w-72 flex-col bg-surface-1 transition-transform duration-200 lg:static lg:translate-x-0 pt-[var(--safe-top)] lg:pt-0 ${',
  ],
])

// mobile header in ChatPageLocal: add safe-area inset on top.
patch('workspace/src/pages/ChatPageLocal.tsx', [
  [
    '<header className="flex items-center gap-2 border-b border-surface-2 px-3 py-2 lg:hidden">',
    '<header className="flex items-center gap-2 border-b border-surface-2 px-3 py-2 pt-[max(var(--safe-top),0.5rem)] lg:hidden">',
  ],
])

// The sidebar mobile overlay (fixed inset-0) is a dimming layer — no change needed.
// The user menu popup in Sidebar is absolute above the footer — fine.
console.log('done')