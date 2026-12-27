// Persistent document store (IndexedDB, account + conversation-partitioned).
// The main agent (and subagents) create / read / edit documents (HTML, Markdown,
// text) stored locally so they can collaborate in place — no regeneration needed.
// Documents never leave the browser; they are shown in the chat and previewable.

import { pk } from './interface'
import { openDB } from './database'

export type DocumentKind =
  | 'html'
  | 'markdown'
  | 'text'
  // The model may pick ANY file extension/type (pdf, csv, json, ts, ...). The
  // browser stores/downloads the raw content as-is with that extension — no
  // server-side generation is needed.
  | (string & {})

export interface LocalDocument {
  id: string
  accountId: string
  conversationId: string
  /** Filename, e.g. `index.html` (`read`/`edit` reference by this). */
  name: string
  kind: DocumentKind
  content: string
  createdAt: number
  updatedAt: number
}

function key(accountId: string | number, conversationId: string, name: string): string {
  // Documents are partitioned by account and conversation. The same filename
  // may exist independently in different chats.
  return `${pk(accountId, conversationId)}:${name}`
}

export async function putDocument(doc: LocalDocument): Promise<void> {
  const db = await openDB()
  await db.put(
    'documents',
    { ...doc, accountId: String(doc.accountId) },
    key(doc.accountId, doc.conversationId, doc.name),
  )
  // Migrate legacy account/name keys to the conversation-partitioned key.
  const legacy = await db.get('documents', pk(doc.accountId, doc.name)) as LocalDocument | undefined
  if (legacy?.conversationId === doc.conversationId) {
    await db.delete('documents', pk(doc.accountId, doc.name))
  }
}

export async function getDocument(
  accountId: string | number,
  name: string,
  conversationId: string,
): Promise<LocalDocument | undefined> {
  const db = await openDB()
  const partitioned = (await db.get(
    'documents',
    key(accountId, conversationId, name),
  )) as LocalDocument | undefined
  if (partitioned) return partitioned
  // Legacy fallback: old records were account/name keyed but still carried the
  // conversation id, so bind them to the requested chat before first edit/save.
  const legacy = await db.get('documents', pk(accountId, name)) as LocalDocument | undefined
  if (legacy && legacy.conversationId === conversationId) return legacy
  return undefined
}

/** Serialize concurrent edits in IndexedDB so each sees the last committed
 * source. Keep the transform synchronous while the transaction is active. */
export async function editDocumentContent(
  accountId: string,
  conversationId: string,
  name: string,
  edit: (content: string) => string | { error: string; hint?: string },
): Promise<LocalDocument | { error: string; hint?: string } | undefined> {
  const db = await openDB()
  const tx = db.transaction('documents', 'readwrite')
  const id = key(accountId, conversationId, name)
  const legacyId = pk(accountId, name)
  const current = await tx.store.get(id) as LocalDocument | undefined
  const doc = current ?? await tx.store.get(legacyId) as LocalDocument | undefined
  if (!doc || doc.conversationId !== conversationId || String(doc.accountId) !== accountId || doc.name !== name) return
  const content = edit(doc.content)
  if (typeof content !== 'string') return content
  const updated = { ...doc, accountId, content, updatedAt: Date.now() }
  await tx.store.put(updated, id)
  if (!current) await tx.store.delete(legacyId)
  await tx.done
  return updated
}

/** List every document in a conversation (for the chat rendering / preview list). */
export async function listConversationDocuments(
  accountId: string | number,
  conversationId: string,
): Promise<LocalDocument[]> {
  const db = await openDB()
  const aid = String(accountId)
  const keys = (await db.getAllKeysFromIndex('documents', 'byConversation', conversationId)) as string[]
  const out: LocalDocument[] = []
  for (const k of keys) {
    if (!String(k).startsWith(`${aid}:`)) continue
    const row = (await db.get('documents', k)) as LocalDocument | undefined
    if (row) out.push(row)
  }
  return out
}

export async function deleteDocument(
  accountId: string | number,
  name: string,
  conversationId: string,
): Promise<void> {
  const db = await openDB()
  await db.delete('documents', key(accountId, conversationId, name))
  const legacy = await db.get('documents', pk(accountId, name)) as LocalDocument | undefined
  if (legacy?.conversationId === conversationId) {
    await db.delete('documents', pk(accountId, name))
  }
}

export async function deleteConversationDocuments(
  accountId: string | number,
  conversationId: string,
): Promise<void> {
  const docs = await listConversationDocuments(accountId, conversationId)
  for (const doc of docs) {
    await deleteDocument(accountId, doc.name, conversationId)
  }
}

/** Remove every document for one account (used by the storage-management clear). */
export async function clearDocuments(accountId: string | number): Promise<void> {
  const db = await openDB()
  const prefix = `${String(accountId)}:`
  const keys = await db.getAllKeys('documents')
  const tx = db.transaction('documents', 'readwrite')
  for (const k of keys) {
    if (String(k).startsWith(prefix)) await tx.objectStore('documents').delete(k)
  }
  await tx.done
}

/** Total bytes of all document content, for the storage-usage report. */
export async function documentsUsageBytes(accountId: string | number): Promise<number> {
  const db = await openDB()
  const prefix = `${String(accountId)}:`
  const all = (await db.getAll('documents')) as LocalDocument[]
  return all.filter((d) => d.accountId === String(accountId) && String(pk(accountId, d.name)).startsWith(prefix))
    .reduce((s, d) => s + d.content.length * 2, 0)
}
export type LibraryFile = Pick<LocalDocument, 'id' | 'conversationId' | 'name' | 'kind' | 'updatedAt'>

/** Read metadata on demand, bounded to this account and its non-deleted chats.
 * Avoid holding the contents of the whole library in memory at once. */
export async function listLibraryFiles(accountId: string, chatIds: ReadonlySet<string>): Promise<LibraryFile[]> {
  const db = await openDB()
  const range = IDBKeyRange.bound(`${accountId}:`, `${accountId};`, false, true)
  const entries = new Map<string, LibraryFile>()
  let cursor = await db.transaction('documents').store.openCursor(range)
  while (cursor) {
    const file = cursor.value as LocalDocument
    if (file.accountId === accountId && chatIds.has(file.conversationId)) {
      const { id, conversationId, name, kind, updatedAt } = file
      entries.set(`${conversationId}:${name}`, { id, conversationId, name, kind, updatedAt })
    }
    cursor = await cursor.continue()
  }
  return [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}
