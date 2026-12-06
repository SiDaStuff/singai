// Inspect AdminPage.tsx around the WebSearchSettings import/render
import { readFileSync } from 'node:fs'

const s = readFileSync('frontend/src/pages/AdminPage.tsx', 'utf8')
const lines = s.split('\n')
console.log('has CRLF:', s.includes('\r\n'))
console.log('line 25:', JSON.stringify(lines[24]))
console.log('line 27:', JSON.stringify(lines[26]))
const wsRenderIdx = lines.findIndex((l) => l.includes('<WebSearchSettings />'))
console.log('wsRender line:', wsRenderIdx + 1, JSON.stringify(lines[wsRenderIdx]))
console.log('import count WebSearchSettings:', (s.match(/WebSearchSettings/g) || []).length)