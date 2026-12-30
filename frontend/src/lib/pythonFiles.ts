import { listConversationAttachments, blobToDataUrl } from './storage/attachments'
import { listConversationDocuments, putDocument } from './storage/documents'
import { binarySource } from './artifactPreview'
import { newId } from './storage/interface'
import { isBinaryKind, mimeForExtension } from './fileKinds'

export interface PythonFile { id: string; name: string; mime: string; bytes: Uint8Array; directory: 'uploads' | 'artifacts' }

/** Resolve bytes from this conversation only. Model-supplied payloads are never used. */
export async function pythonFiles(accountId: string, conversationId: string) {
  const [uploads, documents] = await Promise.all([
    listConversationAttachments(accountId, conversationId),
    listConversationDocuments(accountId, conversationId),
  ])
  const files: PythonFile[] = []
  const warnings: string[] = []
  for (const file of uploads) {
    // FileReader is also needed by Android WebViews and older Blob implementations.
    let bytes: Uint8Array
    if (typeof file.blob.arrayBuffer === 'function') bytes = new Uint8Array(await file.blob.arrayBuffer())
    else {
      const data = await blobToDataUrl(file)
      const raw = atob(data.slice(data.indexOf(',') + 1))
      bytes = Uint8Array.from(raw, c => c.charCodeAt(0))
    }
    if (bytes.length !== file.size) throw new Error(`Could not read the complete file ${file.name}`)
    files.push({ id: file.id, name: file.name, mime: file.mime, bytes, directory: 'uploads' })
  }
  for (const file of documents) {
    const binary = binarySource(file)
    if (isBinaryKind(file.kind) && !binary) warnings.push(file.name + ' is labeled binary but contains an unencoded source. Its stored text is mounted verbatim.')
    files.push({ id: file.id, name: file.name, mime: binary?.type ?? (isBinaryKind(file.kind) ? 'text/plain' : mimeForExtension(file.name, file.kind)), bytes: binary?.bytes ?? new TextEncoder().encode(file.content), directory: 'artifacts' })
  }
  return { files, warnings, artifacts: Object.fromEntries(documents.filter(d => !isBinaryKind(d.kind)).map(d => [d.name, d.content])) }
}

/** Keep binary deliverables local. The inference bridge receives metadata only. */
export async function savePythonFiles(accountId: string, conversationId: string, raw: unknown) {
  if (!raw || typeof raw !== 'object') return raw
  const result = raw as Record<string, unknown>
  const existingFiles = new Map((await listConversationDocuments(accountId, conversationId)).map(file => [file.name, file]))
  const exported: Array<{ id: string; name: string; size: number; link: string }> = []
  for (const file of Array.isArray(result.files) ? result.files : []) {
    if (!file || typeof file.name !== 'string' || (!ArrayBuffer.isView(file.bytes) || Object.prototype.toString.call(file.bytes) !== '[object Uint8Array]') || !file.name || /[\\\p{Cc}]/u.test(file.name) || file.name.startsWith('/') || file.name.split('/').some((part: string) => !part || part === '.' || part === '..')) {
      throw new Error('Python returned an invalid output file')
    }
    const existing = existingFiles.get(file.name)
    const kind = file.name.split('.').pop()?.toLowerCase() || 'bin'
    const mime = mimeForExtension(file.name, kind)
    let text = !isBinaryKind(kind) && (mime.startsWith('text/') || /(?:json|xml|javascript)/.test(mime))
    let decoded = ''
    if (text) {
      try { decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes) } catch { text = false }
    }
    let binary = ''
    if (!text) for (let i = 0; i < file.bytes.length; i += 32768) binary += String.fromCharCode(...file.bytes.subarray(i, i + 32768))
    const now = Date.now()
    const id = existing?.id ?? newId()
    await putDocument({ id, accountId, conversationId, name: file.name, kind: text ? kind : isBinaryKind(kind) ? kind : 'bin', content: text ? decoded : `data:${mime};base64,${btoa(binary)}`, createdAt: existing?.createdAt ?? now, updatedAt: now })
    exported.push({ id, name: file.name, size: file.bytes.length, link: `#artifact/${encodeURIComponent(file.name)}` })
  }
  return { ...result, files: exported }
}
