// Local conversation metadata store (IndexedDB, account-partitioned).

import type { LocalConversation } from './interface'
import { pk } from './interface'
import { openDB } from './database'

function key(accountId: string | number, id: string): string {
  return pk(accountId, id)
}

export async function putConversation(
  accountId: string | number,
  c: LocalConversation,
): Promise<void> {
  const db = await openDB()
  await db.put('conversations', { ...c, accountId: String(accountId) }, key(accountId, c.id))
}

export async function getConversation(
  accountId: string | number,
  id: string,
): Promise<LocalConversation | undefined> {
  const db = await openDB()
  return (await db.get('conversations', key(accountId, id))) as LocalConversation | undefined
}

export async function listConversations(
  accountId: string | number,
  includeDeleted = false,
): Promise<LocalConversation[]> {
  const db = await openDB()
  const aid = String(accountId)
  const all = (await db.getAll('conversations', IDBKeyRange.bound(`${aid}:`, `${aid};`, false, true))) as LocalConversation[]
  return all.filter((c) => c.accountId === aid && (includeDeleted || c.deletedAt === undefined)).sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function deleteConversation(
  accountId: string | number,
  id: string,
): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(['conversations', 'messages', 'attachments', 'documents', 'taskPlans', 'pendingQuestions', 'summaries', 'messageVersions'], 'readwrite')
  const aid = String(accountId)
  const prefix = `${aid}:`
  await tx.objectStore('conversations').delete(key(aid, id))
  await tx.objectStore('summaries').delete(key(aid, id))
  for (const name of ['messages', 'attachments', 'documents', 'messageVersions']) {
    const store = tx.objectStore(name)
    const keys = await store.index('byConversation').getAllKeys(id)
    for (const primaryKey of keys) {
      if (String(primaryKey).startsWith(prefix)) await store.delete(primaryKey)
    }
  }
  for (const name of ['taskPlans', 'pendingQuestions']) {
    const store = tx.objectStore(name)
    let cursor = await store.openCursor(IDBKeyRange.bound(prefix, `${aid};`, false, true))
    while (cursor) {
      if (cursor.value.conversationId === id) await cursor.delete()
      cursor = await cursor.continue()
    }
  }
  await tx.done
}

/** Remove every conversation (and their messages/attachments) for one account. */
export async function clearConversations(accountId: string | number): Promise<void> {
  const db = await openDB()
  const prefix = `${accountId}:`
  for (const store of ['conversations', 'messages', 'attachments', 'messageVersions'] as const) {
    const keys = await db.getAllKeys(store)
    const tx = db.transaction(store, 'readwrite')
    for (const k of keys) {
      if (String(k).startsWith(prefix)) await tx.objectStore(store).delete(k)
    }
    await tx.done
  }
}

export async function updateConversation(
  accountId: string | number,
  id: string,
  change: (conversation: LocalConversation) => void,
): Promise<LocalConversation | undefined> {
  const db = await openDB()
  const tx = db.transaction('conversations', 'readwrite')
  const recordKey = key(accountId, id)
  const conversation = await tx.store.get(recordKey) as LocalConversation | undefined
  if (conversation) {
    change(conversation)
    await tx.store.put(conversation, recordKey)
  }
  await tx.done
  return conversation
}

export async function updateTitle(
  accountId: string | number,
  id: string,
  title: string,
): Promise<LocalConversation | undefined> {
  return updateConversation(accountId, id, (conversation) => {
    conversation.title = title
    conversation.titleSource = 'manual'
    conversation.updatedAt = Date.now()
  })
}

export async function setPinned(
  accountId: string | number,
  id: string,
  pinned: boolean,
): Promise<void> {
  await updateConversation(accountId, id, (conversation) => { conversation.pinned = pinned })
}

export async function setArchived(
  accountId: string | number,
  id: string,
  archived: boolean,
): Promise<void> {
  await updateConversation(accountId, id, (conversation) => { conversation.archived = archived })
}

/** Bind or clear a desktop project folder for a single conversation. */
export async function setProjectFolder(
  accountId: string | number,
  id: string,
  project: { path: string; name: string } | null,
): Promise<LocalConversation | undefined> {
  return updateConversation(accountId, id, (conversation) => {
    if (project) {
      conversation.projectPath = project.path
      conversation.projectName = project.name
    } else {
      delete conversation.projectPath
      delete conversation.projectName
    }
  })
}

/** Hide a conversation without destroying its messages, media, or task records. */
export async function setDeleted(accountId: string | number, id: string, deleted: boolean): Promise<void> {
  await updateConversation(accountId, id, (conversation) => {
    if (deleted) conversation.deletedAt = Date.now()
    else delete conversation.deletedAt
  })
}
