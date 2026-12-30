// Sticky file context for a conversation.
//
// Every file the user uploads is persisted locally (Blob + metadata) and stays
// available to the model on LATER turns — no re-upload, no "please attach it
// again". This module builds the attachment list for a turn:
//
//   * the files attached to THIS message come first (they are the newest),
//   * then the conversation's earlier uploads, newest first,
//   * de-duplicated by name + size so re-attaching the same file never doubles it,
//   * bounded by a file count and a decoded-byte budget so a long conversation
//     cannot grow the request without limit.
//
// The backend independently validates MIME/size/count; this is the client-side
// selection policy only.

import * as att from './storage/attachments'
import type { LocalAttachment } from './storage/interface'
import { MAX_CONTEXT_FILES, MAX_TOTAL_BYTES, dataUrlByteSize } from './attachmentLimits'
import type { AttachmentInput } from './api'

/** Decoded-byte budget for the files forwarded with one turn. Kept below the
 *  server's total cap so base64 expansion + JSON framing still fit the body. */
export const MAX_CONTEXT_BYTES = MAX_TOTAL_BYTES

function keyOf(a: { name: string; size: number }): string {
  return `${a.name}\u0000${a.size}`
}

/** The real decoded size of an attachment. A re-used image (or any caller that
 *  could not measure the file) reports 0; the server rejects a 0-byte claim, so
 *  derive it from the payload instead. */
export function attachmentSize(a: { size: number; dataUrl: string }): number {
  return a.size > 0 ? a.size : dataUrlByteSize(a.dataUrl)
}

/**
 * Build the attachment list for a turn: this message's files plus the
 * conversation's earlier uploads, newest first, de-duplicated and bounded.
 *
 * `explicit` are the files the user just attached (already persisted by the
 * caller, so they also appear in the stored list — de-duplication keeps one copy).
 */
export async function buildStickyAttachments(
  accountId: string | number,
  conversationId: string,
  explicit: AttachmentInput[] = [],
): Promise<AttachmentInput[]> {
  const out: AttachmentInput[] = []
  const seen = new Set<string>()
  let bytes = 0

  const push = (a: AttachmentInput): boolean => {
    if (out.length >= MAX_CONTEXT_FILES) return false
    const size = attachmentSize(a)
    const normalized: AttachmentInput = { ...a, size }
    const k = keyOf(normalized)
    if (seen.has(k)) return false
    if (bytes + size > MAX_CONTEXT_BYTES) return false
    seen.add(k)
    bytes += size
    out.push(normalized)
    return true
  }

  let stored: LocalAttachment[] = []
  try { stored = await att.listConversationUploads(accountId, conversationId) } catch { /* storage is unavailable */ }

  // Resolve each manifest ID to the same local Blob Python will mount. Explicit
  // files were already saved by the send path before this function is called.
  for (const a of explicit) {
    const local = stored.find(file => file.id === a.id) ?? stored.find(file => keyOf(file) === keyOf(a))
    push({ ...a, id: local?.id ?? a.id })
  }

  // Earlier uploads in this conversation, newest first.
  for (const a of stored) {
    if (out.length >= MAX_CONTEXT_FILES) break
    if (bytes >= MAX_CONTEXT_BYTES) break
    // Skip a file whose bytes would blow the budget; a smaller later file may
    // still fit, so keep scanning.
    if (bytes + a.size > MAX_CONTEXT_BYTES) continue
    try {
      const dataUrl = await att.blobToDataUrl(a)
      push({ id: a.id, name: a.name, mime: a.mime, size: a.size, dataUrl })
    } catch {
      /* a missing/corrupt record must not break the turn */
    }
  }
  return out
}

/** The files uploaded in a conversation, newest first (for the UI). */
export async function listConversationFiles(
  accountId: string | number,
  conversationId: string,
): Promise<LocalAttachment[]> {
  try {
    return await att.listConversationUploads(accountId, conversationId)
  } catch {
    return []
  }
}
