// Local pending-question store (Phase 3): persists a paused `ask_user` generation
// so the question and the info needed to resume survive refresh/navigation.

import type { PendingQuestion } from './interface'
import { pk } from './interface'
import { openDB } from './database'

export async function putPendingQuestion(q: PendingQuestion): Promise<void> {
  const db = await openDB()
  // Key by accountId:id (account-partitioned).
  await db.put('pendingQuestions', { ...q, accountId: String(q.accountId) }, `${q.accountId}:${q.id}`)
}

export async function getPendingQuestion(
  accountId: string | number,
  id: string,
): Promise<PendingQuestion | undefined> {
  const db = await openDB()
  return (await db.get('pendingQuestions', pk(accountId, id))) as PendingQuestion | undefined
}

export async function listPendingQuestions(accountId: string | number): Promise<PendingQuestion[]> {
  const db = await openDB()
  const all = (await db.getAll('pendingQuestions')) as PendingQuestion[]
  const aid = String(accountId)
  return all.filter((q) => q.accountId === aid)
}

export async function deletePendingQuestion(accountId: string | number, id: string): Promise<void> {
  const db = await openDB()
  await db.delete('pendingQuestions', pk(accountId, id))
}

/** Record the user's answer on a pending question (idempotent: overwrite is fine,
 *  but the same question can only be answered once by recording answeredAt). */
export async function answerPendingQuestion(
  accountId: string | number,
  id: string,
  answer: string,
): Promise<PendingQuestion | undefined> {
  const q = await getPendingQuestion(accountId, id)
  if (!q) return undefined
  q.answer = answer
  q.answeredAt = Date.now()
  await putPendingQuestion(q)
  return q
}