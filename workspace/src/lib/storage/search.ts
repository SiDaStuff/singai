// Local conversation search over IndexedDB messages (substring over this
// account's messages). Good enough for local search without a server index.

import type { LocalMessage } from './interface'
import { openDB } from './database'

export interface LocalSearchResult {
  messageId: string
  conversationId: string
  role: LocalMessage['role']
  snippet: string
  createdAt: number
}

/** Scan this account's messages (restricted to the given prefix) for `q`. */
export async function searchMessages(
  accountId: string | number,
  q: string,
  limit = 50,
): Promise<LocalSearchResult[]> {
  const db = await openDB()
  const aid = String(accountId)
  const all = (await db.getAll('messages', IDBKeyRange.bound(`${aid}:`, `${aid};`, false, true))) as LocalMessage[]
  const needle = q.toLowerCase()
  const out: LocalSearchResult[] = []
  for (const m of all) {
    if (m.accountId !== aid) continue
    // Only index user + assistant text.
    if (m.role !== 'user' && m.role !== 'assistant') continue
    if (m.content && m.content.toLowerCase().includes(needle)) {
      out.push({
        messageId: m.id,
        conversationId: m.conversationId,
        role: m.role,
        snippet: m.content.slice(0, 200),
        createdAt: m.createdAt,
      })
      if (out.length >= limit) break
    }
  }
  return out
}
