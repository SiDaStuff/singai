import { methodForKind, mimeForExtension } from './fileKinds'
import type { LocalDocument } from './storage/documents'

type FileInfo = Pick<LocalDocument, 'name' | 'kind' | 'content'>

/** An empty file or a text draft with an HTML extension isn't a website yet. */
export function isWebsite(file: FileInfo): boolean {
  return methodForKind(file.kind) === 'html' && /<(?:!doctype\s+html|html|body|head|main|section|article|header|div|h[1-6]|p|nav|svg|canvas|form|table|style|script)\b/i.test(file.content)
}

export function artifactTitle(file: FileInfo): string {
  if (methodForKind(file.kind) !== 'html') return file.name
  const head = file.content.slice(0, 32_768).split(/<(?:body|svg)\b/i)[0]
  const title = /<title\b[^>]*>([^<]{1,500})<\/title\s*>/i.exec(head)?.[1]
  const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", '#39': "'", nbsp: ' ', ndash: '–', mdash: '—', lt: '<', gt: '>' }
  return title?.replace(/&([a-z]+|#39);/gi, (match, key: string) => entities[key.toLowerCase()] ?? match).replace(/\s+/g, ' ').trim()
    || file.name.split(/[/\\]/).pop()?.replace(/\.x?html?$/i, '').replace(/[-_]+/g, ' ').trim() || file.name
}

// srcdoc inherits the embedding page's base URL. A plain #order therefore
// navigates to the host app in an opaque frame, where frame-ancestors blocks
// it. Point only same-document links at the frame's own URL. This works even
// when all inline scripts and <base> are blocked. The saved file is untouched.
// Match whole tags (including quoted >) and skip raw text and comments so a
// code sample, an SVG paint reference or a script string stays byte-for-byte.
const htmlTokens = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe)\b(?:[^>"']|"[^"]*"|'[^']*')*>(?:[\s\S]*?)(?:<\/\1\s*>|$)|<[a-z][\w:.-]*(?:[^>"']|"[^"]*"|'[^']*')*>/gi
const attributes = /(\s+)([^\s="'<>/]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/g

type Asset = { name: string; kind: string; content: string }

function assetPath(ref: string, from = '') {
  // Resolve within the current conversation's virtual tree. Never fetch paths
  // from disk or substitute files with matching suffixes from other folders.
  if (/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(ref)) return
  const parts = ref.startsWith('/') ? [] : from.split('/').slice(0, -1)
  try {
    for (const part of decodeURIComponent(ref.split(/[?#]/, 1)[0]).replaceAll('\\', '/').split('/')) {
      if (part === '..') { if (!parts.pop()) return }
      else if (part && part !== '.') parts.push(part)
    }
    return parts.join('/')
  } catch { return }
}

/** Resolve only real tag attributes. Skip quoted examples inside scripts,
 * comments, raw text, and foreign URLs. Encode bytes, including quotes. */
export function withLocalAssets(html: string, name: string, assets: Asset[]): string {
  if (!assets.length) return html
  const files = new Map(assets.map(asset => [assetPath(asset.name), asset]))
  const cached = new Map<Asset, string>()
  return html.replace(htmlTokens, tag => {
    if (!/^<(?:link|script|img|source|audio|video)\s/i.test(tag)) return tag
    const start = /^<(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(tag)?.[0]
    if (!start) return tag
    return start.replace(attributes, (full, space, key, equals, double, single, bare) => {
      if (!/^(?:href|src)$/i.test(key)) return full
      const path = assetPath((double ?? single ?? bare).trim(), name)
      const asset = path && files.get(path)
      if (!asset) return full
      let url = cached.get(asset)
      if (!url) {
        const mime = /\.css$/i.test(asset.name) || asset.kind === 'css' ? 'text/css'
          : /\.[cm]?js$/i.test(asset.name) || /^(?:javascript|[cm]?js)$/i.test(asset.kind) ? 'text/javascript' : undefined
        url = mime ? `data:${mime};charset=utf-8,${encodeURIComponent(asset.content)}` : binarySource(asset)?.src
        if (!url) return full
        cached.set(asset, url)
      }
      return `${space}${key}${equals}"${url}"`
    }) + tag.slice(start.length)
  })
}

export function previewSectionLinks(source: string, name: string): string {
  const filename = name.split(/[/\\]/).pop()
  return source.replace(htmlTokens, (tag) => {
    if (!/^<(?:a|area)(?:\s|>)/i.test(tag)) return tag
    let internal = false
    let targeted = false
    const rewritten = tag.replace(attributes, (full, space, key, equals, double, single, bare) => {
      if (key.toLowerCase() === 'target') targeted = true
      if (key.toLowerCase() !== 'href') return full
      const href = (double ?? single ?? bare).trim()
      const hash = href.indexOf('#')
      if (hash < 0) return full
      const path = href.slice(0, hash).replace(/^\.\//, '')
      if (path && path !== name && path !== filename) return full
      internal = true
      const quote = double !== undefined ? '"' : single !== undefined ? "'" : ''
      return `${space}${key}${equals}${quote}about:srcdoc${href.slice(hash)}${quote}`
    })
    if (!internal) return tag
    if (targeted) return rewritten.replace(attributes, (full, space, key) => key.toLowerCase() === 'target' ? `${space}target="_self"` : full)
    return rewritten.replace(/^<(a|area)\b/i, '$& target="_self"')
  })
}

/** Match persisted artifacts to their creating turn, including after a reload. A
 * manual edit updates that same card instead of duplicating it at the bottom. */
export function artifactsByTurn(
  documents: LocalDocument[],
  messages: { id: string; role: string; createdAt: number }[],
): Map<string, LocalDocument[]> {
  const cards = new Map<string, LocalDocument[]>()
  const turns = messages.filter((message) => message.role === 'assistant').reverse()
  for (const file of documents) {
    const owner = turns.find((message) => message.createdAt <= file.createdAt)
    if (owner) cards.set(owner.id, [...(cards.get(owner.id) ?? []), file])
  }
  return cards
}

/** Tool start carries the filename. Terminal events can omit arguments. */
export function watchArtifactWrites(since: number) {
  const writes = new Map<string, string>()
  let opened = false
  return (tool: { name: string; id: string; status: string; args?: Record<string, unknown> }) => {
    if (!/^(?:(?:create|edit)_(?:artifact|document)|edit_artifact_section)$/.test(tool.name)) return
    const name = String(tool.args?.name ?? writes.get(tool.id) ?? '').trim()
    if (tool.status === 'start') { writes.set(tool.id, name); return }
    writes.delete(tool.id)
    if (tool.status !== 'success') return
    // Resolve against the store, never a tool's claim of success. Once the
    // user closes a preview, later writes in this turn mustn't steal focus.
    return (files: LocalDocument[]) => {
      if (opened) return
      const file = files.filter((item) => (!name || item.name === name) && item.updatedAt >= since)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
      if (file) opened = true
      return file
    }
  }
}

/** Static, bounded feedback for the model before it hands off the page. No
 * parsing via DOM or network access. Never echo arbitrary markup in a warning. */
export function brokenSectionLinks(html: string): number {
  const targets = new Map<string, number>()
  const links = new Set<string>()
  for (const [tag] of html.matchAll(htmlTokens)) {
    if (/^<(?:!|script\b|style\b|textarea\b|title\b|iframe\b|xmp\b)/i.test(tag)) continue
    const anchor = /^<(?:a|area)\s/i.test(tag)
    const ids = new Set<string>()
    for (const match of tag.matchAll(attributes)) {
      const key = match[2].toLowerCase()
      const value = (match[4] ?? match[5] ?? match[6]).trim()
      if (key === 'id' || (anchor && key === 'name')) ids.add(value)
      if (!anchor || key !== 'href' || !value.startsWith('#') || value.length < 2 || /^#(?:top|:~:text=.+)$/i.test(value)) continue
      try { links.add(decodeURIComponent(value.slice(1))) } catch { links.add(value.slice(1)) }
    }
    for (const id of ids) targets.set(id, (targets.get(id) ?? 0) + 1)
  }
  return [...links].filter((link) => targets.get(link) !== 1).length
}

/** Only decode an explicitly encoded binary payload. Construct the MIME type
 * from the file registry, never the untrusted data URL header. */
export function binarySource(file: FileInfo) {
  if (methodForKind(file.kind) !== 'binary') return
  const body = /^data:[^,]{0,150};base64,([a-z\d+/=\s]+)$/i.exec(file.content.trim())?.[1]?.replace(/\s/g, '')
  if (!body || body.length > 2_000_000) return
  try {
    const raw = atob(body)
    const type = mimeForExtension('', file.kind)
    const bytes = Uint8Array.from(raw, char => char.charCodeAt(0))
    return { bytes, type, src: `data:${type};base64,${body}` }
  } catch { return }
}
