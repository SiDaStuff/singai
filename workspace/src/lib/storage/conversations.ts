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
): Promise<LocalConversation[]> {
  const db = await openDB()
  const all = (await db.getAll('conversations')) as LocalConversation[]
  const aid = String(accountId)
  return all.filter((c) => c.accountId === aid).sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function deleteConversation(
  accountId: string | number,
  id: string,
): Promise<void> {
  const db = await openDB()
  await db.delete('conversations', key(accountId, id))
}

/** Remove every conversation (and their messages/attachments) for one account. */
export async function clearConversations(accountId: string | number): Promise<void> {
  const db = await openDB()
  const prefix = `${accountId}:`
  for (const store of ['conversations', 'messages', 'attachments'] as const) {
    const keys = await db.getAllKeys(store)
    const tx = db.transaction(store, 'readwrite')
    for (const k of keys) {
      if (String(k).startsWith(prefix)) await tx.objectStore(store).delete(k)
    }
    await tx.done
  }
}

export async function updateTitle(
  accountId: string | number,
  id: string,
  title: string,
): Promise<LocalConversation | undefined> {
  const db = await openDB()
  const c = await getConversation(accountId, id)
  if (!c) return undefined
  c.title = title
  c.updatedAt = Date.now()
  await db.put('conversations', c, key(accountId, id))
  return c
}

export async function setPinned(
  accountId: string | number,
  id: string,
  pinned: boolean,
): Promise<void> {
  const db = await openDB()
  const c = await getConversation(accountId, id)
  if (c) {
    c.pinned = pinned
    await db.put('conversations', c, key(accountId, id))
  }
}

export async function setArchived(
  accountId: string | number,
  id: string,
  archived: boolean,
): Promise<void> {
  const db = await openDB()
  const c = await getConversation(accountId, id)
  if (c) {
    c.archived = archived
    await db.put('conversations', c, key(accountId, id))
  }
}

/** Bind or clear a desktop project folder for a single conversation. */
export async function setProjectFolder(
  accountId: string | number,
  id: string,
  project: { path: string; name: string } | null,
): Promise<LocalConversation | undefined> {
  const db = await openDB()
  const c = await getConversation(accountId, id)
  if (!c) return undefined
  if (project) {
    c.projectPath = project.path
    c.projectName = project.name
  } else {
    delete c.projectPath
    delete c.projectName
  }
  await db.put('conversations', c, key(accountId, id))
  return c
}