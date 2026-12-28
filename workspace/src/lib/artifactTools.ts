// Pure string helpers for the ARTIFACT section tools (list_artifact_sections,
// view_artifact_section, edit_artifact_section). Kept dependency-free of
// IndexedDB so they are trivially unit-testable and shared by the local-tool
// bridge. Operating on plain strings means the same logic works whether the
// artifact is an HTML page, Markdown, or a code file.

export interface ArtifactSection {
  /** Section title, e.g. "# Overview" or "## Setup". */
  title: string
  /** 1-based first line of the section (inclusive). */
  startLine: number
  /** 1-based last line of the section (inclusive). */
  endLine: number
  /** Character offset (UTF-16) of the section's first character. */
  startChar: number
  /** Character offset just past the section's last character. */
  endChar: number
}

/** Locate a single edit in the original UTF-16 text, including overlapping
 * occurrences. Only section searches tolerate differences in whitespace. */
export function findEditRange(text: string, search: string, tolerateWhitespace = false):
  { start: number; end: number } | 'missing' | 'ambiguous' {
  if (!search) return 'missing'
  const start = text.indexOf(search)
  if (start !== -1) {
    if (text.indexOf(search, start + 1) !== -1) return 'ambiguous'
    return { start, end: start + search.length }
  }
  if (!tolerateWhitespace || !search.trim()) return 'missing'

  // Collapse only for lookup. Walk the original runs in order to restore the
  // raw offsets, including CRLF pairs, before splicing the literal replacement.
  const collapse = (value: string) => value.replace(/\s+/g, ' ')
  const range = findEditRange(collapse(text), collapse(search.trim()))
  if (typeof range === 'string') return range
  for (const run of text.matchAll(/\s{2,}/g)) {
    if (run.index >= range.end) break
    const skipped = run[0].length - 1
    if (run.index < range.start) range.start += skipped
    range.end += skipped
  }
  return range
}

/**
 * Index the named sections of a text artifact.
 *
 * Recognized headings:
 *   * Markdown ATX headings (`# ...` `## ...` ... `###### ...`)
 *   * Setext headings (a line of `=`/`-` under a title line)
 *   * HTML heading elements `<h1>`…`<h6>` (opening-tag text content)
 *   * Code fallback: a top-level line that looks like a comment banner or a
 *     function/class definition is also captured so code files get sections.
 *
 * Sections are contiguous: each runs from its heading line up to (not including)
 * the next heading. Returns them in file order.
 */
export function indexArtifactSections(content: string): ArtifactSection[] {
  if (!content) return []
  const lines = content.split('\n')
  const sections: ArtifactSection[] = []
  // Absolute char offset of where each line starts.
  const lineStart: number[] = []
  let acc = 0
  for (const line of lines) {
    lineStart.push(acc)
    acc += line.length + 1 // +1 for the '\n'
  }
  const headingLines: number[] = []
  for (let i = 0; i < lines.length; i += 1) {
    if (isHeadingLine(lines[i], lines[i + 1])) headingLines.push(i)
  }
  // Code files may have several consecutive "heading-looking" comment blocks;
  // also capture function/class declarations as section titles. A banner or
  // declaration only starts a section at a top-level boundary (start of file or
  // after a blank line) so a mid-block comment or chained call is not split.
  for (let i = 0; i < lines.length; i += 1) {
    const t = codeSectionTitle(lines[i])
    if (!t) continue
    const atTop = i === 0 || (i > 0 && lines[i - 1].trim() === '')
    if (atTop) headingLines.push(i)
  }
  const unique = [...new Set(headingLines)].sort((a, b) => a - b)
  if (unique.length === 0) return []

  for (let i = 0; i < unique.length; i += 1) {
    const start = unique[i]
    const end = i + 1 < unique.length ? unique[i + 1] - 1 : lines.length - 1
    const title = sectionTitleOf(lines[start], lines[start + 1]).trim() || `Line ${start + 1}`
    sections.push({
      title,
      startLine: start + 1,
      endLine: end + 1,
      startChar: lineStart[start],
      endChar: lineStart[end] + lines[end].length,
    })
  }
  return sections
}

function codeSectionTitle(line: string): string | null {
  const t = line.trim()
  // HTML comments are recognized literally, not by an HTML-filtering regexp.
  if (t.startsWith('<!--')) return t.slice(4).trim() || null
  // Other code comment banners.
  const m = t.match(/^\s*(?:\/\/|#|\/-\/|\*\s|--|;\s|\/\*\s)\s*(.+?)\s*$/)
  if (m?.[1] && m[1].length >= 3) return m[1]
  // A function/class declaration (fallback heading readers can use).
  const decl = t.match(/^(?:export\s+|async\s+)*(?:function|class|const|let|fun|def|pub\s+fn)\s+([A-Za-z_][A-Za-z0-9_]*)\(/)
  if (decl?.[1]) return decl[1]
  return null
}

function isHeadingLine(line: string, next?: string): boolean {
  const t = line.trim()
  if (!t) return false
  // Markdown ATX.
  if (/^#{1,6}\s+\S/.test(t)) return true
  // Setext: current line is a title and the next is === (or a long --- row).
  if (next !== undefined && /^=+\s*$/.test(next.trim())) return true
  if (next !== undefined && /^-{3,}\s*$/.test(next.trim())) return true
  // HTML headings.
  if (/^<h[1-6][\s>]/i.test(t)) return true
  return false
}

function sectionTitleOf(line: string, next?: string): string {
  const t = line.trim()
  const atx = t.match(/^#{1,6}\s+(.*)$/)
  if (atx) return atx[1]
  // Parse only in an inert document; return text, never serialized markup.
  if (/^<h[1-6][\s>]/i.test(t)) {
    const doc = new DOMParser().parseFromString(t, 'text/html')
    const heading = doc.body.firstElementChild
    if (heading && /^H[1-6]$/.test(heading.tagName)) return heading.textContent ?? ''
  }
  if (next !== undefined && /^=+\s*$/.test(next.trim())) return t
  if (next !== undefined && /^-{2,}\s*$/.test(next.trim())) return t
  // Code comment banner → strip the leading comment marker.
  const banner = t.match(/^\s*(?:\/\/|#|\/-\/|\*\s|--|;\s|\/\*\s)\s*(.+?)\s*$/)
  if (banner) return banner[1]
  // Function/class/const declaration → use the declared name as the title.
  const decl = t.match(/^(?:export\s+|async\s+|pub\s+)*\s*(?:function|class|fun|def|fn)\s+([A-Za-z_][A-Za-z0-9_]*)/)
  if (decl) return decl[1]
  const constDecl = t.match(/^(?:export\s+)*\s*(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/)
  if (constDecl) return constDecl[1]
  return t
}

/** Return the 1-based line range's [startChar, endChar) for a line view. The
 *  end is exclusive of the final selected line's trailing newline (a 1-line
 *  view of the last line carries no trailing break). */
export function lineRangeChars(content: string, startLine: number, endLine: number): {
  start: number
  end: number
} {
  const lines = content.split('\n')
  // A file that ends in '\n' yields a trailing '' element that is not a real
  // line; drop it so a clamped 99-line range reads exactly the visible lines.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const s = Math.max(1, startLine)
  const e = Math.min(lines.length, endLine < s ? s : endLine)
  let start = 0
  for (let i = 0; i < s - 1 && i < lines.length; i += 1) start += lines[i].length + 1
  // Lines s..e inclusive; newlines come from the line breaks BETWEEN them only.
  let end = start
  for (let i = s - 1; i < e && i < lines.length; i += 1) end += lines[i].length
  end += Math.max(0, e - s)
  return { start, end: Math.min(end, content.length) }
}

/**
 * Find the section whose character range contains `char` (or nearest preceding).
 * Returns the section object, or the last one if `char` is past all sections.
 */
export function sectionContaining(content: string, char: number): ArtifactSection | null {
  const sections = indexArtifactSections(content)
  if (sections.length === 0) return null
  for (const s of sections) {
    if (char >= s.startChar && char <= s.endChar) return s
  }
  // char falls in a gap (e.g. before the first heading) → nearest following.
  const following = sections.find((s) => s.startChar >= char)
  return following ?? sections[sections.length - 1]
}
