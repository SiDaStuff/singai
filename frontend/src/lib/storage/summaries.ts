// Local compaction-summary store (IndexedDB, account-partitioned). Summaries are
// stored SEPARATELY from the original messages and never replace them.

import type { LocalSummary } from './interface'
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