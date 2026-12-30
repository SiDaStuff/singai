// Attachment limits shared by the composer, the send path and the sticky-context
// selector. The backend enforces the same numbers independently (never trust the
// client), so these are UI convenience + a single source of truth for the client.

/** Maximum files a single message may carry. */
export const MAX_FILES_PER_MESSAGE = 32

/** Maximum files kept in the conversation's automatic context. Every uploaded
 *  file stays available to the model on later turns; when more than this many
 *  have been uploaded, the most recent ones win. */
export const MAX_CONTEXT_FILES = 32

/** Per-file byte cap (mirrors the server's SING_UPLOAD_MAX_FILE default). */
export const MAX_FILE_BYTES = 128 * 1024 * 1024

/** Total bytes across all files in one message (mirrors SING_UPLOAD_MAX_TOTAL). */
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024

/** Human-readable byte size, e.g. "1.4 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  const mb = kb / 1024
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
}

/** Byte length of a base64 `data:` URL payload (0 when it carries no bytes). */
export function dataUrlByteSize(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return 0
  const meta = dataUrl.slice(0, comma)
  const payload = dataUrl.slice(comma + 1)
  if (!meta.includes(';base64')) return payload.length
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
}
