// Persistent conversation media context.
//
// Every image/artifact in a conversation lives in IndexedDB as a Blob with
// metadata (source, parent, op prompt/model). On a follow-up turn the user should
// NOT have to re-upload: this module picks the most relevant image(s) to forward
// automatically — typically the most recent working version for an edit, or an
// explicitly-referenced earlier image. Selection respects "don't blindly attach
// every image" and flags ambiguity so the UI can ask which image is meant.

import * as att from './storage/attachments'
import type { LocalAttachment, MediaSource, LocalMessageRole } from './storage/interface'
import { newId } from './storage/interface'

// Guarantee strictly increasing createdAt so "latest" is well-defined even when
// two saves land in the same millisecond (edit chains / rapid iterations).
let lastCreatedAt = 0
function nextCreatedAt(): number {
  const now = Date.now()
  if (now <= lastCreatedAt) lastCreatedAt += 1
  else lastCreatedAt = now
  return lastCreatedAt
}

/** A media record as seen by the media-context selector. */
export interface MediaRecord {
  attachment: LocalAttachment
  /** Ancestry depth: the original has depth 0, first edit 1, etc. */
  version: number
}

/**
 * Heuristic: does a user message look like an image-EDIT or image-touching
 * request? ("make it darker", "change the background", "add a logo" while there
 * are images present.) Loose but only used to bias selection toward the latest
 * image; it never fabricates an edit.
 */
const EDIT_HINTS = /\b(edit|redesign|recolor|recolour|darken|lighten|change|modify|adjust|make|tweak|update|fix|swap|remove|add|crop|change the|turn it into|same but|version|shirt|logo|icon|background)\b/i

/** Resolve the media to forward for the current turn.
 *
 *  * `explicitRefs`: media ids the user explicitly chose this turn (e.g. picked
 *    from history). Those win over "newest".
 *  * Otherwise, only forward for an image-touching (edit-style) request, and use
 *    the most recent working image of the current version chain. If several
 *    INDEPENDENT images (different ancestry roots) coexist and the request could
 *    target any of them, return `{ ambiguous: true, candidates }` so the UI asks.
 *  * Never blindly attaches every image; a plain text query forwards nothing.
 */
export async function selectMediaForTurn(
  accountId: string | number,
  conversationId: string,
  userText: string,
  explicitRefs: string[] = [],
): Promise<{ media: LocalAttachment[]; ambiguous?: boolean; candidates?: MediaRecord[] }> {
  const images = await att.listConversationImages(accountId, conversationId)
  if (images.length === 0) return { media: [] }

  // 1. Explicit user choices win.
  if (explicitRefs.length > 0) {
    const chosen = images.filter((i) => explicitRefs.includes(i.id))
    if (chosen.length > 0) return { media: chosen }
  }

  // 2. Only forward context for image-touching requests.
  if (!EDIT_HINTS.test(userText)) return { media: [] }

  // 3. Are all recent images one version chain (versions of each other) or
  //    several independent images? A continuous edit chain → use the latest.
  const roots = new Set<string>()
  for (const a of images) roots.add(rootId(a, images))
  if (roots.size === 1) {
    return { media: [images[0]] } // newest of the single chain = current working image
  }

  // Several independent images + edit-style request + no explicit target = ask.
  const candidates = images.map((a) => ({ attachment: a, version: versionOf(a, images) }))
  return { ambiguous: true, candidates, media: [] }
}

/** Trace an image to its ancestry root (first ancestor without a parent). */
function rootId(a: LocalAttachment, all: LocalAttachment[]): string {
  const seen = new Set<string>([a.id])
  let cur = a
  while (cur.parentMediaId && !seen.has(cur.parentMediaId)) {
    seen.add(cur.parentMediaId)
    const parent = all.find((x) => x.id === cur.parentMediaId)
    if (!parent) break
    cur = parent
  }
  return cur.id
}

/** The current "working" image for a conversation (most recent, default target). */
export async function currentWorkingImage(
  accountId: string | number,
  conversationId: string,
): Promise<LocalAttachment | undefined> {
  return att.latestImage(accountId, conversationId)
}

/** Version depth: how many ancestors an image has (0 = original). */
export function versionOf(a: LocalAttachment, all: LocalAttachment[]): number {
  let depth = 0
  let cur = a
  const seen = new Set<string>()
  while (cur.parentMediaId && !seen.has(cur.parentMediaId)) {
    seen.add(cur.parentMediaId)
    const parent = all.find((x) => x.id === cur.parentMediaId)
    if (!parent) break
    depth += 1
    cur = parent
  }
  return depth
}

/** Build an ancestry chain from newest to oldest (for version navigation). */
export function mediaAncestry(a: LocalAttachment, all: LocalAttachment[]): LocalAttachment[] {
  const chain: LocalAttachment[] = [a]
  const seen = new Set<string>([a.id])
  let cur = a
  while (cur.parentMediaId && !seen.has(cur.parentMediaId)) {
    seen.add(cur.parentMediaId)
    const parent = all.find((x) => x.id === cur.parentMediaId)
    if (!parent) break
    chain.push(parent)
    cur = parent
  }
  return chain
}

/**
 * Persist a media record for a conversation/message, linking it to a parent
 * (the image it was derived from) for version tracking. Returns the stored id.
 */
export async function saveMediaContext(
  accountId: string | number,
  conversationId: string,
  messageId: string | undefined,
  media: {
    blob: Blob
    name: string
    mime: string
    source: MediaSource
    parentMediaId?: string
    opModel?: string
    opPrompt?: string
  },
): Promise<string> {
  const id = newId()
  const isImage = media.mime.startsWith('image/')
  // Canonical binary representation is the Blob (one copy, never base64 in
  // localStorage). Temp object URLs / data URLs are derived on demand and
  // revoked — never durably stored alongside the Blob.
  await att.putAttachment(String(accountId), {
    id,
    accountId: String(accountId),
    conversationId,
    messageId,
    kind: media.source === 'upload' ? 'upload' : 'generated',
    name: media.name,
    mime: media.mime,
    size: media.blob.size,
    blob: media.blob,
    createdAt: nextCreatedAt(),
    isImage,
    source: media.source,
    parentMediaId: media.parentMediaId,
    opModel: media.opModel,
    opPrompt: media.opPrompt,
  })
  return id
}

/** Convert a stored media record back into an AttachmentInput for re-sending. */
export async function storedToAttachment(a: LocalAttachment) {
  const dataUrl = await att.blobToDataUrl(a)
  return { name: a.name, mime: a.mime, size: a.size, dataUrl }
}

export type { LocalMessageRole }