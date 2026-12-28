// Local image/artifact Blob store (IndexedDB, account-partitioned). Blobs, not
// base64 strings. Used for uploads, generated images, previews and documents.

import type { LocalAttachment } from './interface'
import { pk } from './interface'
import { openDB } from './database'

function key(accountId: string | number, id: string): string {
  return pk(accountId, id)
}

export async function putAttachment(
  accountId: string | number,
  a: LocalAttachment,
): Promise<void> {
  const db = await openDB()
  await db.put('attachments', { ...a, accountId: String(accountId) }, key(accountId, a.id))
}

export async function getAttachment(
  accountId: string | number,
  id: string,
): Promise<LocalAttachment | undefined> {
  const db = await openDB()
  return (await db.get('attachments', key(accountId, id))) as LocalAttachment | undefined
}

export async function listConversationAttachments(
  accountId: string | number,
  conversationId: string,
): Promise<LocalAttachment[]> {
  const db = await openDB()
  const aid = String(accountId)
  // Collect primary keys via the index, then load each record by key. Reading by
  // key preserves Blobs (some IndexedDB impls / fake-indexeddb don't clone Blobs
  // on index-value reads), which matters because we re-send media bytes later.
  const keys = (await db.getAllKeysFromIndex(
    'attachments',
    'byConversation',
    conversationId,
  )) as string[]
  const tx = db.transaction('attachments', 'readonly')
  const rows = await Promise.all(keys.filter(k => String(k).startsWith(`${aid}:`)).map(k => tx.store.get(k)))
  await tx.done
  return rows.filter((row): row is LocalAttachment => row?.accountId === aid && row.conversationId === conversationId)
}

export async function deleteAttachment(
  accountId: string | number,
  id: string,
): Promise<void> {
  const db = await openDB()
  await db.delete('attachments', key(accountId, id))
}

export async function deleteConversationAttachments(
  accountId: string | number,
  conversationId: string,
): Promise<void> {
  for (const a of await listConversationAttachments(accountId, conversationId)) {
    await deleteAttachment(accountId, a.id)
  }
}

/** All images in a conversation, newest-first (the media-context registry). */
export async function listConversationImages(
  accountId: string | number,
  conversationId: string,
): Promise<LocalAttachment[]> {
  const all = await listConversationAttachments(accountId, conversationId)
  return all
    .filter((a) => (a.isImage ?? a.mime.startsWith('image/')))
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** Every file the USER uploaded in a conversation, newest-first. These stay in
 *  the model's context on later turns (no re-upload), so they are kept separate
 *  from generated/edited media. */
export async function listConversationUploads(
  accountId: string | number,
  conversationId: string,
): Promise<LocalAttachment[]> {
  const all = await listConversationAttachments(accountId, conversationId)
  return all
    .filter((a) => a.kind === 'upload' || a.source === 'upload')
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** The single most recent image in a conversation (default edit/vision target). */
export async function latestImage(
  accountId: string | number,
  conversationId: string,
): Promise<LocalAttachment | undefined> {
  const imgs = await listConversationImages(accountId, conversationId)
  return imgs[0]
}

/** Turn a Blob into a temporary object URL, revoking any prior one. */
export function toObjectURL(blob: Blob): string {
  return URL.createObjectURL(blob)
}

/** Rebuild a `data:<mime>;base64,...` URL from a locally-stored media Blob so it
 *  can be re-sent to the stateless infer endpoint automatically (Part 1 —
 *  providers need the bytes again on follow-ups). The Blob is the single canonical
 *  binary; the data URL is derived on demand and never stored alongside it. */
export async function blobToDataUrl(a: LocalAttachment): Promise<string> {
  return blobBytesToDataUrl(a.mime, a.blob)
}

/** Convert a Blob's bytes into a data URL (best-effort; empty prefix on failure). */
async function blobBytesToDataUrl(mime: string, blob: Blob): Promise<string> {
  try {
    const anyBlob = blob as unknown as {
      arrayBuffer?: () => Promise<ArrayBuffer>
      size?: number
    }
    let buf: Uint8Array
    if (typeof anyBlob.arrayBuffer === 'function') {
      buf = new Uint8Array(await anyBlob.arrayBuffer())
    } else if (typeof anyBlob.size === 'number' && anyBlob.size > 0) {
      buf = new Uint8Array(await new Response(blob).arrayBuffer())
    } else {
      return `data:${mime};base64,`
    }
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < buf.length; i += chunk) {
      binary += String.fromCharCode(...buf.subarray(i, i + chunk))
    }
    return `data:${mime};base64,${btoa(binary)}`
  } catch {
    return `data:${mime};base64,`
  }
}

/** Download through the native destination picker in the app, never silently. */
export async function downloadAttachment(a: LocalAttachment): Promise<import('../nativeSave').SaveResult> {
  const { saveImageSource } = await import('../nativeSave')
  const url = URL.createObjectURL(a.blob)
  try {
    // The source saver handles arbitrary binary bytes, not only images.
    return await saveImageSource(url, a.name || 'sing-ai-file')
  } finally {
    URL.revokeObjectURL(url)
  }
}