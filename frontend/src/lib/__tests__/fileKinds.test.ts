// fileKinds: the workspace file-type registry (MIME map, text vs binary split,
// preview/edit method). Exercises the large list of text-based kinds the agent
// may generate and the user can download/edit/use.
import { describe, it, expect } from 'vitest'
import {
  TEXT_KINDS,
  BINARY_KINDS,
  isTextKind,
  isBinaryKind,
  methodForKind,
  kindLabel,
  mimeForExtension,
  textKindsProse,
} from '../fileKinds'

describe('fileKinds — text vs binary split', () => {
  it('treats a broad set of text kinds as text (editable/previewable)', () => {
    for (const k of ['md', 'json', 'css', 'csv', 'tsv', 'yaml', 'ts', 'tsx', 'js', 'py', 'go', 'rs', 'java', 'cpp', 'h', 'sql', 'xml', 'svg', 'log', 'toml', 'ini', 'tex', 'rst', 'sh', 'graphql']) {
      expect(isTextKind(k), k).toBe(true)
      expect(isBinaryKind(k), k).toBe(false)
    }
  })

  it('treats office/binary containers as binary (download-only, no editor)', () => {
    for (const k of ['pdf', 'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'odt', 'zip', 'gz', 'png', 'jpg', 'mp3', 'mp4']) {
      expect(isBinaryKind(k), k).toBe(true)
      expect(isTextKind(k), k).toBe(false)
    }
  })

  it('methodForKind selects HTML, JavaScript, text, or download-only previews', () => {
    expect(methodForKind('html')).toBe('html')
    expect(methodForKind('markdown')).toBe('text')
    expect(methodForKind('json')).toBe('text')
    expect(methodForKind('js')).toBe('javascript')
    expect(methodForKind('MJS')).toBe('javascript')
    expect(methodForKind('docx')).toBe('binary')
    expect(methodForKind('PDF')).toBe('binary') // case-insensitive
  })

  it('is case-insensitive', () => {
    expect(isTextKind('JSON')).toBe(true)
    expect(isBinaryKind('PDF')).toBe(true)
  })

  it('kindLabel normalizes common kinds for the badge', () => {
    expect(kindLabel('md')).toBe('markdown')
    expect(kindLabel('markdown')).toBe('markdown')
    expect(kindLabel('html')).toBe('html')
    expect(kindLabel('css')).toBe('css')
  })
})

describe('fileKinds — MIME map breadth (download types)', () => {
  it('maps a wide range of extensions to real MIME types', () => {
    const cases: [string, string][] = [
      ['index.html', 'text/html'],
      ['main.py', 'text/x-python'],
      ['app.ts', 'text/typescript'],
      ['data.json', 'application/json'],
      ['styles.css', 'text/css'],
      ['notes.md', 'text/markdown'],
      ['rows.csv', 'text/csv'],
      ['cfg.yaml', 'text/yaml'],
      ['report.pdf', 'application/pdf'],
      ['file.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['slide.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['image.png', 'image/png'],
      ['script.sql', 'text/x-sql'],
    ]
    for (const [name, want] of cases) {
      expect(mimeForExtension(name), name).toBe(want)
    }
  })

  it('falls back to text/plain for unlisted names without a kind', () => {
    expect(mimeForExtension('readme.unknown')).toBe('text/plain')
  })

  it('prefers the real filename extension over a coarse kind', () => {
    // kind=code, but the filename carries the precise extension.
    expect(mimeForExtension('main.py', 'text')).toBe('text/x-python')
  })

  it('uses the kind when the name has no extension', () => {
    expect(mimeForExtension('report', 'json')).toBe('application/json')
  })
})

describe('fileKinds — roster sanity', () => {
  it('the prose roster is non-trivial and comma-separated', () => {
    const prose = textKindsProse()
    expect(prose.split(',').length).toBeGreaterThanOrEqual(20)
    expect(TEXT_KINDS.length).toBeGreaterThanOrEqual(40)
    expect(BINARY_KINDS.length).toBeGreaterThanOrEqual(15)
  })
})
