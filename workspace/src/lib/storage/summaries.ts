// Local compaction-summary store (IndexedDB, account-partitioned). Summaries are
// stored SEPARATELY from the original messages and never replace them.

import type { LocalMessage, LocalSummary } from './interface'
import { pk } from './interface'
import { openDB } from './database'

export async function putSummary(s: LocalSummary): Promise<void> {
  const db = await openDB()
  const key = `${s.accountId}:${s.conversationId}`
  await db.put('summaries', { ...s, id: key }, key)
}

export async function getSummary(
  accountId: string | number,
  conversationId: string,
): Promise<LocalSummary | undefined> {
  const db = await openDB()
  return (await db.get('summaries', pk(accountId, conversationId))) as LocalSummary | undefined
}

/** Old offsets are not evidence of coverage after a rewind, import, or deletion. */
export function summaryCoversHistory(summary: LocalSummary, messages: LocalMessage[]): boolean {
  return summary.startIndex === 0 && Number.isInteger(summary.endIndex) && summary.endIndex >= 0 &&
    messages[0]?.id === summary.startMessageId && messages[summary.endIndex]?.id === summary.endMessageId
}

/** Commit only if the source prefix and prior summary still match the snapshot.
 * One transaction prevents an edit/rewind during inference from installing a stale handoff. */
export async function putSummaryIfUnchanged(
  summary: LocalSummary,
  source: LocalMessage[],
  previous?: LocalSummary,
): Promise<boolean> {
  const db = await openDB()
  const tx = db.transaction(['messages', 'summaries'], 'readwrite')
  const rows = ((await tx.objectStore('messages').index('byConversation').getAll(summary.conversationId)) as LocalMessage[])
    .filter((m) => m.accountId === summary.accountId).sort((a, b) => a.createdAt - b.createdAt)
  const current = await tx.objectStore('summaries').get(pk(summary.accountId, summary.conversationId)) as LocalSummary | undefined
  const signature = (messages: LocalMessage[]) => JSON.stringify(messages.map((m) => [m.id, m.role, m.content, m.attachments, m.trace, m.generation?.pending]))
  if (signature(rows.slice(0, source.length)) !== signature(source) ||
      JSON.stringify(current) !== JSON.stringify(previous)) {
    await tx.done
    return false
  }
  await tx.objectStore('summaries').put(summary, pk(summary.accountId, summary.conversationId))
  await tx.done
  return true
}

export async function listSummaries(accountId: string | number): Promise<LocalSummary[]> {
  const db = await openDB()
  const all = (await db.getAll('summaries')) as LocalSummary[]
  const aid = String(accountId)
  return all.filter((s) => s.accountId === aid)
}

export async function deleteSummary(
  accountId: string | number,
  conversationId: string,
): Promise<void> {
  const db = await openDB()
  await db.delete('summaries', pk(accountId, conversationId))
}

/** Bump the version on an existing summary without overwriting content. */
export async function bumpSummaryVersion(
  accountId: string | number,
  conversationId: string,
): Promise<LocalSummary | undefined> {
  const existing = await getSummary(accountId, conversationId)
  if (!existing) return undefined
  existing.version += 1
  await putSummary(existing)
  return existing
}