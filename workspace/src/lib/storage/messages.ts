// Local messages store (IndexedDB, account-partitioned). Messages belong to a
// local conversation and are keyed `accountId:messageId`.

import type { LocalMessage } from './interface'
import { pk } from './interface'
import { openDB } from './database'

function key(accountId: string | number, id: string): string {
  return pk(accountId, id)
}

export async function putMessage(
  accountId: string | number,
  m: LocalMessage,
): Promise<void> {
  const db = await openDB()
  await db.put('messages', { ...m, accountId: String(accountId) }, key(accountId, m.id))
}

export async function getMessage(
  accountId: string | number,
  id: string,
): Promise<LocalMessage | undefined> {
  const db = await openDB()
  return (await db.get('messages', key(accountId, id))) as LocalMessage | undefined
}

export async function listMessages(
  accountId: string | number,
  conversationId: string,
): Promise<LocalMessage[]> {
  const db = await openDB()
  const filtered = await db.getAllFromIndex('messages', 'byConversation', conversationId)
  const aid = String(accountId)
  return (filtered as LocalMessage[])
    .filter((m) => m.accountId === aid)
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** Every message this account owns, newest first. Used by conversation-wide
 *  search tools; scans the store directly so messages whose conversation header
 *  is missing (deleted/legacy) are still searchable. */
export async function listAccountMessages(
  accountId: string | number,
): Promise<LocalMessage[]> {
  const db = await openDB()
  const all = (await db.getAll('messages')) as LocalMessage[]
  const aid = String(accountId)
  return all.filter((m) => m.accountId === aid).sort((a, b) => b.createdAt - a.createdAt)
}

export async function deleteConversationMessages(
  accountId: string | number,
  conversationId: string,
): Promise<void> {
  const db = await openDB()
  const rows = await listMessages(accountId, conversationId)
  const tx = db.transaction('messages', 'readwrite')
  for (const m of rows) {
    await tx.objectStore('messages').delete(key(accountId, m.id))
  }
  await tx.done
}

/** Delete every message in a conversation that comes AFTER the given message
 *  (by creation order). Used to "revert the chat to an edited message". The edited
 *  message itself is preserved. */
export async function deleteMessagesAfter(
  accountId: string | number,
  conversationId: string,
  messageId: string,
): Promise<void> {
  const rows = await listMessages(accountId, conversationId)
  const idx = rows.findIndex((m) => String(m.id) === messageId)
  if (idx === -1) return
  const db = await openDB()
  const tx = db.transaction('messages', 'readwrite')
  for (const m of rows.slice(idx + 1)) {
    await tx.objectStore('messages').delete(key(accountId, m.id))
  }
  await tx.done
}

export async function replaceMessageContent(
  accountId: string | number,
  id: string,
  content: string,
  tokens?: { input?: number; output?: number },
): Promise<void> {
  const db = await openDB()
  const m = await getMessage(accountId, id)
  if (m) {
    m.content = content
    if (tokens?.input !== undefined) m.inputTokens = tokens.input
    if (tokens?.output !== undefined) m.outputTokens = tokens.output
    await db.put('messages', m, key(accountId, id))
  }
}
