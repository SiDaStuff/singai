// Task engine (Phase 4): local-first task plans, dependency validation, and the
// task state machine. Pure/validated operations over the taskPlans store. All
// records stay in IndexedDB (backend remains stateless). Assignee is main_agent.

import { openDB } from './storage/database'
import { pk, newId, type TaskPlan, type TaskPlanStatus, type TaskRecord, type TaskStatus } from './storage/interface'
import * as tp from './storage/taskPlans'
import type { TaskPlanRecord } from './storage/taskPlans'

/** Allowed task transitions. Retrying/reopening is an explicit permitted move. */
const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  queued: ['ready', 'cancelled'],
  ready: ['in_progress', 'completed', 'blocked', 'waiting_user', 'queued', 'cancelled'],
  in_progress: ['waiting_user', 'blocked', 'reviewing', 'completed', 'failed', 'cancelled'],
  waiting_user: ['in_progress', 'blocked', 'cancelled'],
  blocked: ['in_progress', 'ready', 'cancelled'],
  reviewing: ['completed', 'failed', 'in_progress'],
  completed: ['in_progress', 'queued', 'ready'], // explicit reopen/retry
  failed: ['queued', 'ready', 'in_progress'], // retry
  cancelled: ['queued', 'ready'],
}

/** Allowed plan transitions. */
const PLAN_TRANSITIONS: Record<TaskPlanStatus, TaskPlanStatus[]> = {
  draft: ['active', 'cancelled'],
  active: ['waiting_user', 'reviewing', 'completed', 'failed', 'cancelled'],
  waiting_user: ['active', 'completed', 'cancelled'],
  reviewing: ['completed', 'active', 'failed', 'cancelled'],
  completed: [],
  failed: ['active'],
  cancelled: [],
}

export type NewTaskInput = Pick<
  TaskRecord,
  'title' | 'description' | 'completionCriteria'
> & { dependencies?: number[] /* indices into the input tasks array */ }

export type NewPlanInput = {
  title: string
  objective: string
  rationale?: string
  tasks: NewTaskInput[]
}

export interface EngineResult<T = unknown> {
  ok: boolean
  error?: string
  plan?: TaskPlanRecord
  value?: T
}

function isPermitted(from: TaskStatus, to: TaskStatus): boolean {
  return (TASK_TRANSITIONS[from] ?? []).includes(to)
}
function isPermittedPlan(from: TaskPlanStatus, to: TaskPlanStatus): boolean {
  return (PLAN_TRANSITIONS[from] ?? []).includes(to)
}

/** A dependency-resolved task (indices already converted to stable string ids). */
type DepInput = {
  id: string
  title: string
  description?: string
  completionCriteria?: string
  dependencies: string[]
}

/**
 * Validate a task graph: reject circular dependencies and references to missing
 * tasks. Returns the set of task ids and an error message if invalid.
 */
function validateDependencies(tasks: DepInput[], existingIds: string[]): { ok: true } | { ok: false; error: string } {
  const all = new Set([...existingIds, ...tasks.map((t) => t.id)])
  for (const t of tasks) {
    for (const dep of t.dependencies ?? []) {
      if (!all.has(dep)) {
        return { ok: false, error: `task depends on missing task '${dep}'` }
      }
    }
  }
  // Cycle detection (DFS).
  const visiting = new Set<string>()
  const done = new Set<string>()
  const adj = new Map<string, string[]>()
  for (const t of tasks) adj.set(t.id, t.dependencies ?? [])
  for (const id of all) if (!adj.has(id)) adj.set(id, [])
  const visit = (id: string): boolean => {
    if (done.has(id)) return false
    if (visiting.has(id)) return true
    visiting.add(id)
    for (const n of adj.get(id) ?? []) if (visit(n)) return true
    visiting.delete(id)
    done.add(id)
    return false
  }
  for (const id of all) if (visit(id)) return { ok: false, error: 'circular dependency detected' }
  return { ok: true }
}

/**
 * Atomically create a task plan and its tasks. Invalid plans (missing deps, cycles,
 * empty) leave NO partial task records behind (single atomic IndexedDB write).
 */
export async function createTaskPlan(
  accountId: string,
  conversationId: string,
  input: NewPlanInput,
): Promise<EngineResult> {
  if (!input.title?.trim() || !input.tasks?.length) {
    return { ok: false, error: 'a plan needs a title and at least one task' }
  }
  // Idempotency (Part B #10): don't create a second plan for a conversation that
  // already has a live (draft/active/waiting/reviewing) plan.
  const live = (await tp.listPlans(accountId, conversationId)).find((p) =>
    ['draft', 'active', 'waiting_user', 'reviewing'].includes(planStatusFromTasks(p)),
  )
  if (live) {
    return { ok: false, error: 'a task plan already exists for this conversation; use get_task_plan to resume it', plan: live }
  }
  // Assign stable, client-generated task ids, then resolve dependency indices to
  // those ids (so an invalid graph can be rejected before anything is saved).
  const ids = input.tasks.map(() => newId())
  const withIds: DepInput[] = input.tasks.map((t, i) => {
    const deps = (t.dependencies ?? []).map((idx) => {
      const target = ids[idx]
      if (!target) return `__missing:${idx}__`
      return target
    })
    return {
      id: ids[i],
      title: t.title,
      description: t.description,
      completionCriteria: t.completionCriteria,
      dependencies: deps,
    }
  })
  const check = validateDependencies(withIds, [])
  if (!check.ok) return { ok: false, error: check.error }

  const now = Date.now()
  const planId = newId()
  const plan: TaskPlanRecord = {
    id: planId,
    accountId,
    conversationId,
    title: input.title.trim(),
    objective: input.objective?.trim() ?? '',
    status: 'draft',
    version: 1,
    rationale: input.rationale,
    createdAt: now,
    updatedAt: now,
    tasks: withIds.map((t) => ({
      id: t.id,
      planId,
      accountId,
      conversationId,
      title: t.title,
      description: t.description,
      completionCriteria: t.completionCriteria,
      dependencies: t.dependencies ?? [],
      status: t.dependencies && t.dependencies.length > 0 ? 'queued' : ('ready' as TaskStatus),
      assignee: 'main_agent',
      createdAt: now,
      updatedAt: now,
    })),
  }
  await tp.putTaskPlan(plan)
  return { ok: true, plan }
}

export async function getPlan(
  accountId: string,
  conversationId: string,
): Promise<EngineResult> {
  const plan = await tp.latestPlan(accountId, conversationId)
  return { ok: true, plan }
}

/** Whether a task's dependencies are all completed (ready to start). */
export function dependenciesMet(plan: TaskPlanRecord, taskId: string): boolean {
  const task = plan.tasks.find((t) => t.id === taskId)
  if (!task) return false
  for (const dep of task.dependencies) {
    const depTask = plan.tasks.find((t) => t.id === dep)
    if (!depTask || depTask.status !== 'completed') return false
  }
  return true
}

/** Which tasks are ready to start given current statuses. */
export function readyTasks(plan: TaskPlanRecord): TaskRecord[] {
  return plan.tasks.filter(
    (t) => (t.status === 'ready' || t.status === 'queued') && dependenciesMet(plan, t.id),
  )
}

type TaskChange = { taskId: string; to: TaskStatus; result?: string }

export function updateTask(
  accountId: string,
  planId: string,
  taskId: string,
  to: TaskStatus,
  opts: { result?: string; expectedVersion?: number } = {},
) {
  return updateTasks(accountId, planId, [{ taskId, to, result: opts.result }], opts)
}

/** Serialize parallel tool calls. Validate the full batch on the IndexedDB
 * snapshot before writing anything, promoting dependents in submission order. */
export async function updateTasks(
  accountId: string,
  planId: string,
  changes: TaskChange[],
  opts: { expectedVersion?: number; conversationId?: string } = {},
): Promise<EngineResult & { changed?: boolean; completed?: string[] }> {
  if (!changes.length || changes.length > 32 || new Set(changes.map(c => c.taskId)).size !== changes.length) {
    return { ok: false, error: 'Provide 1 to 32 distinct task IDs.' }
  }
  const db = await openDB()
  const tx = db.transaction('taskPlans', 'readwrite')
  const key = pk(accountId, planId)
  const plan = await tx.store.get(key) as TaskPlanRecord | undefined
  if (!plan || (opts.conversationId && plan.conversationId !== opts.conversationId)) {
    return { ok: false, error: 'plan not found' }
  }
  if (plan.status === 'cancelled') return { ok: false, error: 'plan was cancelled' }
  const now = Date.now()
  const completed: string[] = []
  let changed = false
  for (const { taskId, to, result } of changes) {
    const task = plan.tasks.find(t => t.id === taskId)
    if (!task) return { ok: false, error: `task not found: ${taskId}` }
    const from = task.status
    const note = result?.trim()
    // A replay must not rewrite evidence, bump the version or send a badge.
    if (from === to && (to === 'completed' ? task.result?.trim() : !note || note === task.result)) continue
    if (opts.expectedVersion !== undefined && plan.version !== opts.expectedVersion) {
      return { ok: false, error: 'plan version conflict; reload and retry' }
    }
    if (['ready', 'in_progress', 'completed'].includes(to) && !dependenciesMet(plan, taskId)) {
      return { ok: false, error: `${task.title}: dependencies are not complete. Submit prerequisites first.` }
    }
    if (from !== to && !isPermitted(from, to)) {
      return { ok: false, error: `${task.title}: invalid transition ${from} -> ${to}` }
    }
    if (to === 'completed' && !note) {
      return { ok: false, error: `${task.title}: use complete_task with a summary of the verified result. Leave unfinished work open.` }
    }
    changed = true
    task.status = to
    task.updatedAt = now
    if (from === 'completed') {
      delete task.completedAt
      delete task.result
    }
    if (note) task.result = note
    if (to === 'in_progress' || to === 'completed') task.startedAt ??= now
    if (to === 'completed') {
      task.completedAt = now
      completed.push(taskId)
      for (const dep of plan.tasks) {
        if (dep.status === 'queued' && dep.dependencies.includes(taskId) && dependenciesMet(plan, dep.id)) {
          dep.status = 'ready'
          dep.updatedAt = now
        }
      }
    }
  }
  if (changed) {
    plan.version += 1
    plan.updatedAt = now
    plan.status = planStatusFromTasks(plan)
    await tx.store.put(plan, key)
  }
  await tx.done
  return { ok: true, plan, changed, completed }
}

/**
 * Revise a plan: add tasks, update dependencies, retitle. Preserves completed
 * tasks and history. Requires the current version (optimistic concurrency).
 */
export async function reviseTaskPlan(
  accountId: string,
  planId: string,
  revision: { title?: string; addTasks?: NewTaskInput[]; expectedVersion: number },
): Promise<EngineResult> {
  const plan = await tp.getTaskPlan(accountId, planId)
  if (!plan) return { ok: false, error: 'plan not found' }
  if (plan.version !== revision.expectedVersion) {
    return { ok: false, error: 'plan version conflict; reload and retry' }
  }
  const existingIds = plan.tasks.map((t) => t.id)
  const newIds = (revision.addTasks ?? []).map(() => newId())
  const combined = [
    ...plan.tasks.map((t) => ({ id: t.id, dependencies: t.dependencies })),
    ...(revision.addTasks ?? []).map((t, i) => ({
      ...t,
      id: newIds[i],
      dependencies: (t.dependencies ?? []).map((idx) => {
        const withinNew = idx >= 0 && idx < (revision.addTasks?.length ?? 0)
        const target = withinNew ? newIds[idx] : existingIds[idx]
        return target ?? ''
      }).filter(Boolean),
    })),
  ]
  const newTaskInputs = combined.slice(plan.tasks.length) as DepInput[]
  const check = validateDependencies(newTaskInputs, existingIds)
  if (!check.ok) return { ok: false, error: check.error }
  const now = Date.now()
  if (revision.title) plan.title = revision.title
  plan.tasks.push(
    ...newTaskInputs.map((t) => ({
      id: t.id,
      planId,
      accountId,
      conversationId: plan.conversationId,
      title: t.title,
      description: t.description,
      completionCriteria: t.completionCriteria,
      dependencies: t.dependencies ?? [],
      status: (t.dependencies && t.dependencies.length > 0 ? 'queued' : 'ready') as TaskStatus,
      assignee: 'main_agent' as const,
      createdAt: now,
      updatedAt: now,
    })),
  )
  plan.version += 1
  plan.updatedAt = now
  plan.status = planStatusFromTasks(plan)
  await tp.putTaskPlan(plan)
  return { ok: true, plan }
}

/** Cancel a plan: keep completed tasks, mark unfinished tasks cancelled. Guards on
 *  the DERIVED plan status so a logically-completed plan can't be cancelled. */
export async function cancelPlan(accountId: string, planId: string): Promise<EngineResult> {
  const plan = await tp.getTaskPlan(accountId, planId)
  if (!plan) return { ok: false, error: 'plan not found' }
  const derived = planStatusFromTasks(plan)
  if (!isPermittedPlan(derived, 'cancelled')) return { ok: false, error: 'plan cannot be cancelled from its current state' }
  const now = Date.now()
  for (const t of plan.tasks) {
    if (t.status !== 'completed' && t.status !== 'cancelled' && t.status !== 'failed') {
      t.status = 'cancelled'
      t.updatedAt = now
    }
  }
  plan.status = 'cancelled'
  plan.version += 1
  plan.updatedAt = now
  await tp.putTaskPlan(plan)
  return { ok: true, plan }
}

/** Delete a plan entirely (all tasks + the plan record). Unlike `cancelPlan`,
 *  which keeps a cancelled record, this removes the list completely. */
export async function clearPlan(accountId: string, planId: string): Promise<EngineResult> {
  const plan = await tp.getTaskPlan(accountId, planId)
  if (!plan) return { ok: false, error: 'plan not found' }
  await tp.deleteTaskPlan(accountId, planId)
  return { ok: true }
}

/** Recompute a plan's overall status from its tasks (for progress UI). */
export function planStatusFromTasks(plan: TaskPlanRecord): TaskPlanStatus {
  if (plan.tasks.length === 0) return plan.status
  const waitUser = plan.tasks.some((t) => t.status === 'waiting_user')
  const anyActive = plan.tasks.some((t) => ['in_progress', 'reviewing'].includes(t.status))
  const allDone = plan.tasks.every((t) => t.status === 'completed')
  const anyFail = plan.tasks.some((t) => t.status === 'failed')
  // Completed plans need every task completed; otherwise derive from activity.
  if (!anyActive && allDone) return 'completed'
  if (anyFail && !anyActive) return 'failed'
  if (waitUser && !anyActive) return 'waiting_user'
  if (anyActive) return 'active'
  if (plan.tasks.every((t) => t.status === 'completed' || t.status === 'cancelled')) return 'cancelled'
  if (plan.status === 'draft' && plan.tasks.every((t) => ['ready', 'queued'].includes(t.status))) return 'draft'
  return 'active'
}

export type { TaskPlan, TaskRecord }
