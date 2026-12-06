// Patch AdminPage.tsx (CRLF-safe): add EmbeddingSettings import + render
import { readFileSync, writeFileSync } from 'node:fs'

const p = 'frontend/src/pages/AdminPage.tsx'
let s = readFileSync(p, 'utf8')
const orig = s
// Normalize to LF for matching, then restore CRLF at the end.
const lf = s.replace(/\r\n/g, '\n')

const imp = "import { WebSearchSettings } from '../components/AdminWebSearch'\n"
if (!lf.includes("import { EmbeddingSettings } from '../components/EmbeddingSettings'")) {
  const next = lf.replace(imp, imp + "import { EmbeddingSettings } from '../components/EmbeddingSettings'\n")
  console.log('import added:', next !== lf)
  const lfWithImport = next
  s = lfWithImport.replace(/\n/g, '\r\n')
} else {
  console.log('import already present')
}

const lf2 = s.replace(/\r\n/g, '\n')
const wsRender = '      <WebSearchSettings />\n'
if (lf2.includes(wsRender) && !lf2.includes('<EmbeddingSettings />')) {
  const next = lf2.replace(wsRender, wsRender + '      <EmbeddingSettings />\n')
  console.log('render added:', next !== lf2)
  s = next.replace(/\n/g, '\r\n')
} else {
  console.log('render already present or not found')
}

writeFileSync(p, s)
console.log('changed:', s !== orig)