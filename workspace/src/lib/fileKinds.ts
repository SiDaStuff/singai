// fileKinds: the single source of truth for document/file kinds in the workspace.
//
// The agent creates documents whose `kind` is any text-based extension it picks.
// This module decides, for a given kind/extension:
//   - methodForKind → how to preview/open it ('html' | 'text' | 'binary')
//   - mimeForExtension → what the browser sends when downloading
//   - the curated TEXT_KINDS roster the tool schema advertises, and
//   - whether the inline editor is usable ('text'/'html' yes; 'binary' no — the
//     raw string in storage for a binary container would be mojibake).
//
// Everything here is a pure function so it is fully unit-testable.

export type FileMethod = 'html' | 'javascript' | 'text' | 'binary'

/**
 * Curated roster of TEXT-BASED extensions the model may generate and that the user
 * can edit/preview/download as real text. Kept deliberately large: any file the
 * model produces as a UTF-8/ASCII text payload with one of these extensions.
 * This list is exported so the backend tool schema can advertise it and tests can pin it.
 */
export const TEXT_KINDS = [
  // Markup / documents
  'html', 'htm', 'xhtml', 'xml', 'md', 'markdown', 'rst', 'adoc', 'asciidoc',
  'txt', 'text', 'tex', 'latex', 'org', 'mdx',
  // Data / structured
  'json', 'jsonl', 'ndjson', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'ini', 'cfg',
  'conf', 'env', 'properties', 'json5',
  // Code
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
  'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'php', 'swift', 'scala', 'clj', 'cljs',
  'lua', 'r', 'pl', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'sql', 'graphql', 'gql', 'proto', 'prisma', 'vue', 'svelte',
  // Styles / config
  'css', 'scss', 'sass', 'less', 'styl', 'postcss',
  // Web / other textual
  'svg', 'wasm.txt', 'webmanifest', 'map',
  // Docs / logs / misc text
  'log', 'diff', 'patch', 'gitignore', 'dockerfile', 'makefile',
] as const

/** Extensions that are generally BINARY containers — the generated text may be
 *  mojibake if treated as editable text, so they are Download-only (no editor,
 *  no text preview). The agent should usually produce these from base64/parsed
 *  input rather than raw text. */
export const BINARY_KINDS = [
  'bin', 'dat', 'npy', 'npz', 'parquet', 'sqlite', 'db', 'wasm', 'pdf', 'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'odt', 'ods', 'odp',
  'epub', 'mobi', 'zip', 'gz', 'tar', 'bz2', '7z', 'rar',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'heic', 'avif',
  'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'wma',
  'mp4', 'webm', 'mov', 'avi', 'mkv', 'flv', 'wmv',
] as const

const TEXT_SET: ReadonlySet<string> = new Set(TEXT_KINDS)
const BINARY_SET: ReadonlySet<string> = new Set(BINARY_KINDS)

/** Is `kind` one of the known raw-binary containers (no editor/text preview)? */
export function isBinaryKind(kind: string): boolean {
  return BINARY_SET.has(kind.toLowerCase())
}

export function isTextKind(kind: string): boolean {
  return TEXT_SET.has(kind.toLowerCase())
}

/** How to open a document of this kind (for preview + inline edit decisions). */
export function methodForKind(kind: string): FileMethod {
  const k = kind.toLowerCase()
  if (k === 'html' || k === 'htm' || k === 'xhtml') return 'html'
  if (k === 'js' || k === 'mjs' || k === 'cjs') return 'javascript'
  if (isBinaryKind(k)) return 'binary'
  return 'text'
}

/** Human label for UI badges. */
export function kindLabel(kind: string): string {
  const k = kind.toLowerCase()
  if (k === 'md' || k === 'markdown') return 'markdown'
  if (k === 'html' || k === 'htm' || k === 'xhtml') return 'html'
  if (k === 'txt' || k === 'text') return 'text'
  return k
}

/**
 * Comprehensive extension → MIME map for downloads. Untracked extensions fall
 * back to a sensible default (application/octet-stream for binary-ish, else
 * text/plain). `kind` is the document's stored kind; `name` supplies the real
 * extension when finer-grained than the kind (e.g. kind=code, name=main.py).
 */
export function mimeForExtension(name: string, kind?: string): string {
  const dotIdx = name.lastIndexOf('.')
  const ext =
    (dotIdx >= 0 && dotIdx < name.length - 1 ? name.slice(dotIdx + 1) : '') ||
    kind ||
    ''
  const e = ext.toLowerCase()
  if (!e) return 'text/plain'
  const table: Record<string, string> = {
    // text / markup
    html: 'text/html', htm: 'text/html', xhtml: 'application/xhtml+xml',
    xml: 'application/xml', svg: 'image/svg+xml',
    md: 'text/markdown', markdown: 'text/markdown', rst: 'text/x-rst', tex: 'text/x-tex',
    txt: 'text/plain', text: 'text/plain', log: 'text/plain',
    // data
    json: 'application/json', jsonl: 'application/jsonl', ndjson: 'application/jsonl',
    json5: 'application/json5', csv: 'text/csv', tsv: 'text/tab-separated-values',
    yaml: 'text/yaml', yml: 'text/yaml', toml: 'application/toml', ini: 'text/plain',
    // code
    js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
    jsx: 'text/jsx', ts: 'text/typescript', tsx: 'text/tsx',
    py: 'text/x-python', rb: 'text/x-ruby', go: 'text/x-go', rs: 'text/x-rust',
    java: 'text/x-java-source', kt: 'text/x-kotlin', kts: 'text/x-kotlin',
    c: 'text/x-c', h: 'text/x-c', cpp: 'text/x-c++', hpp: 'text/x-c++', cc: 'text/x-c++',
    cs: 'text/x-csharp', php: 'text/x-php', swift: 'text/x-swift', scala: 'text/x-scala',
    lua: 'text/x-lua', r: 'text/x-r', pl: 'text/x-perl',
    sh: 'application/x-sh', bash: 'application/x-sh', zsh: 'application/x-sh',
    ps1: 'text/powershell', bat: 'text/bat', cmd: 'text/bat',
    sql: 'text/x-sql', graphql: 'application/graphql', gql: 'application/graphql',
    // styles
    css: 'text/css', scss: 'text/x-scss', sass: 'text/x-sass', less: 'text/x-less',
    // web
    webmanifest: 'application/manifest+json',
    // docs / office-ish that may have been produced as text
    rt: 'text/rtf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    pdf: 'application/pdf', odt: 'application/vnd.oasis.opendocument.text',
    ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
    // archive / binary
    zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', heic: 'image/heic',
    flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/ogg', mkv: 'video/x-matroska',
    npy: 'application/octet-stream', npz: 'application/zip', parquet: 'application/vnd.apache.parquet', sqlite: 'application/vnd.sqlite3', db: 'application/vnd.sqlite3',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', avi: 'video/x-msvideo',
  }
  if (table[e]) return table[e]
  // Fallback: unknown extension, decide text vs binary by whether we track it.
  return isTextKind(e) ? 'text/plain' : 'application/octet-stream'
}

/** A comma-separated prose list of the text kinds (for the tool schema description). */
export function textKindsProse(): string {
  return TEXT_KINDS.filter((k) => !k.includes('.')).join(', ')
}
