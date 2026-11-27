// Local task-plan store (Phase 4). Account-partitioned, conversation-scoped, and
// stored ONLY in IndexedDB — the backend stays stateless. A plan record holds its
// metadata plus its ordered tasks array, so create/upsert is atomic.

import type { TaskPlan, TaskRecord } from './interface'
import { pk } from './interface'
import { openDB } from './database'

/** A persisted task plan with its tasks (single atomic record). */
export interface TaskPlanRecord extends TaskPlan {
  tasks: TaskRecord[]
}

export type { TaskRecord }

export async function putTaskPlan(rec: TaskPlanRecord): Promise<void> {
  const db = await openDB()
  await db.put('taskPlans', { ...rec, accountId: String(rec.accountId) }, pk(rec.accountId, rec.id))
}

export async function getTaskPlan(
  accountId: string | number,
  planId: string,
): Promise<TaskPlanRecord | undefined> {
  const db = await openDB()
  return (await db.get('taskPlans', pk(accountId, planId))) as TaskPlanRecord | undefined
}

/** List all plans for a conversation (usually 0 or 1). Account-scoped. */
export async function listPlans(
  accountId: string | number,
  conversationId: string,
): Promise<TaskPlanRecord[]> {
  const db = await openDB()
  const all = (await db.getAll('taskPlans')) as TaskPlanRecord[]
  const aid = String(accountId)
  return all
    .filter((p) => p.accountId === aid && p.conversationId === conversationId)
    .sort((a, b) => a.createdAt - b.createdAt)
}

export async function deleteTaskPlan(accountId: string | number, planId: string): Promise<void> {
  const db = await openDB()
  await db.delete('taskPlans', pk(accountId, planId))
}

export async function deleteConversationTaskPlans(
  accountId: string | number,
  conversationId: string,
): Promise<void> {
  for (const plan of await listPlans(accountId, conversationId)) {
    await deleteTaskPlan(accountId, plan.id)
  }
}

/** The most recent plan for a conversation, if any. */
export async function latestPlan(
  accountId: string | number,
  conversationId: string,
): Promise<TaskPlanRecord | undefined> {
  const list = await listPlans(accountId, conversationId)
  return list[list.length - 1]
}

/** Remove EVERY task plan for an account (used by "Clear local data"). */
export async function clearAccountTaskPlans(accountId: string | number): Promise<void> {
  const db = await openDB()
  const all = (await db.getAll('taskPlans')) as TaskPlanRecord[]
  const aid = String(accountId)
  for (const p of all.filter((x) => x.accountId === aid)) {
    await db.delete('taskPlans', pk(accountId, p.id))
  }
}