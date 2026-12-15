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
  const aid = String(accountId)
  const tx = db.transaction(['messages', 'summaries'], 'readwrite')
  const store = tx.objectStore('messages')
  const previous = await store.get(key(aid, m.id)) as LocalMessage | undefined
  // Continuation/import paths also update messages through putMessage, not just
  // replaceMessageContent. Never leave a handoff covering overwritten content.
  const changed = !previous || previous.conversationId !== m.conversationId || previous.content !== m.content || previous.role !== m.role ||
    previous.createdAt !== m.createdAt || JSON.stringify(previous.attachments) !== JSON.stringify(m.attachments) ||
    JSON.stringify(previous.trace) !== JSON.stringify(m.trace)
  if (changed) {
    for (const conversationId of new Set([m.conversationId, ...(previous ? [previous.conversationId] : [])])) {
      const summaryKey = pk(aid, conversationId)
      const summary = await tx.objectStore('summaries').get(summaryKey)
      if (!summary) continue
      // Read just the boundary, not the full conversation on every streaming
      // snapshot. Equal timestamps invalidate conservatively (index ties vary).
      const end = await store.get(key(aid, summary.endMessageId)) as LocalMessage | undefined
      if ((previous?.conversationId === conversationId && end && previous.createdAt <= end.createdAt) ||
          (m.conversationId === conversationId && end && m.createdAt <= end.createdAt)) {
        await tx.objectStore('summaries').delete(summaryKey)
      }
    }
  }
  await store.put({ ...m, accountId: aid }, key(aid, m.id))
  await tx.done
}

export async function getMessage(
  accountId: string | number,
  id: string,
): Promise<LocalMessage | undefined> {
  const db = await openDB()
  return (await db.get('messages', key(accountId, id))) as LocalMessage | undefined
}

function compareMessages(first: LocalMessage, second: LocalMessage) {
  return first.createdAt - second.createdAt || Number(first.role === 'assistant') - Number(second.role === 'assistant')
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
    .sort(compareMessages)
}

/** Every message this account owns, newest first. Used by conversation-wide
 *  search tools; scans the store directly so messages whose conversation header
 *  is missing (deleted/legacy) are still searchable. */
export async function listAccountMessages(
  accountId: string | number,
): Promise<LocalMessage[]> {
  const db = await openDB()
  const aid = String(accountId)
  const all = (await db.getAll('messages', IDBKeyRange.bound(`${aid}:`, `${aid};`, false, true))) as LocalMessage[]
  return all.filter((m) => m.accountId === aid).sort((a, b) => b.createdAt - a.createdAt)
}

export async function deleteConversationMessages(
  accountId: string | number,
  conversationId: string,
): Promise<void> {
  const db = await openDB()
  const rows = await listMessages(accountId, conversationId)
  const tx = db.transaction(['messages', 'summaries'], 'readwrite')
  for (const m of rows) {
    await tx.objectStore('messages').delete(key(accountId, m.id))
  }
  await tx.objectStore('summaries').delete(pk(accountId, conversationId))
  await tx.done
}

/** Delete every message in a conversation that comes AFTER the given message
 *  (by creation order). Used to "revert the chat to an edited message". The edited
 *  message itself is preserved. */
export async function deleteMessagesAfter(
  accountId: string | number,
  conversationId: string,
  messageId: string,
  editedContent?: string,
): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(['messages', 'summaries'], 'readwrite')
  const store = tx.objectStore('messages')
  const rows = (await store.index('byConversation').getAll(conversationId) as LocalMessage[])
    .filter((message) => message.accountId === String(accountId))
    .sort(compareMessages)
  const idx = rows.findIndex((message) => message.id === messageId)
  if (idx === -1) throw new Error('The original message is no longer available.')
  if (editedContent !== undefined) {
    await store.put({ ...rows[idx], content: editedContent }, key(accountId, messageId))
  }
  for (const m of rows.slice(idx + 1)) {
    await tx.objectStore('messages').delete(key(accountId, m.id))
  }
  await tx.objectStore('summaries').delete(pk(accountId, conversationId))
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
    const tx = db.transaction(['messages', 'summaries'], 'readwrite')
    await tx.objectStore('messages').put(m, key(accountId, id))
    await tx.objectStore('summaries').delete(pk(accountId, m.conversationId))
    await tx.done
  }
}
