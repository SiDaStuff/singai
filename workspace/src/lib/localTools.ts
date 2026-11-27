// Local-data tool executor (Part 1 bridge). Given a backend `client_tool_request`
// for a local-data tool (personal memory / conversation search / historical
// message retrieval), it executes the operation against the authenticated user's
// IndexedDB and posts ONLY the minimal relevant result back. It never transmits
// the full database, never touches another account's data, and validates the tool
// id + arguments before acting.

import * as mem from './storage/memories'
import * as msgs from './storage/messages'
import * as engine from './taskEngine'
import * as docs from './storage/documents'
import { newId } from './storage/interface'
import { checkArtifact } from './artifactCheck'
import {
  setLocalToolHandler,
  postToolResult,
  type LocalToolRequest,
} from './api'

const MAX_RESULTS = 25
const MAX_PREVIEW_CHARS = 200

/** Register the handler for BACKEND-issued client tool requests, scoped to one
 *  account + conversation. Must be (re)called when the account/conversation changes. */
/**
 * Enable the local-data tool bridge for an account + conversation. The task tools
 * (create/update/complete/revise/cancel) execute against IndexedDB through
 * `executeLocalTool`; `onTaskPlanChanged` is invoked (fire-and-forget) after any
 * task-tool that may have changed the persisted plan, so the UI (TaskPanel) can
 * re-read the live plan. Never carries the DB — just a signal.
 */
export interface ExecutionContract {
  id: string
  planId: string
  /** Explicit in-scope task ids, or undefined = advance all remaining work. */
  requestedTaskIds?: string[]
}

/**
 * Enable the local-data tool bridge for an account + conversation. The task tools
 * execute against IndexedDB through `executeLocalTool`; `onTaskPlanChanged` is
 * invoked (fire-and-forget) after any task-tool that may have changed the plan;
 * `onExecutionContract` is invoked when the model calls `begin_task_execution`
 * (the host tracks the contract to enforce completion).
 */
export function enableLocalToolBridge(
  accountId: string,
  conversationId?: string | null,
  onTaskPlanChanged?: (conversationId: string) => void,
  onExecutionContract?: (contract: ExecutionContract) => void,
): void {
  setLocalToolHandler(async (req: LocalToolRequest) => {
    const result = await executeLocalTool(accountId, conversationId ?? undefined, req, {
      onTaskPlanChanged,
      onExecutionContract,
    })
    // Post minimal result back (best-effort; if it fails the turn times out).
    await postToolResult(req.request_id, result)
  })
}

/** Disable the bridge (e.g. on logout). */
export function disableLocalToolBridge(): void {
  setLocalToolHandler(null)
}

/** Validate + execute a local tool. Returns a JSON-serializable result. Bounded,
 *  account-scoped, never includes unrelated content. Exported for testing. */
export async function executeLocalTool(
  accountId: string,
  conversationId: string | undefined,
  req: LocalToolRequest,
  opts?: {
    onTaskPlanChanged?: (conversationId: string) => void
    onExecutionContract?: (contract: ExecutionContract) => void
  },
): Promise<unknown> {
  const args = req.args ?? {}
  // Signal plan changes to the host UI (TaskPanel re-reads the live plan).
  const notify = (ok: boolean) => {
    if (ok && conversationId) opts?.onTaskPlanChanged?.(conversationId)
  }
  try {
    switch (req.tool_id) {
      case 'personal_memory': {
        const op = String(args['operation'] ?? 'search')
        if (op === 'save' || op === 'set') {
          const key = String(args['key'] ?? '')
          const value = String(args['value'] ?? '')
          if (!key) return { error: 'key is required' }
          await mem.putMemory(accountId, key, value.slice(0, 4096))
          return { ok: true, saved: key }
        }
        if (op === 'get' || op === 'retrieve') {
          const key = String(args['key'] ?? '')
          const m = await mem.getMemory(accountId, key)
          return m ? { found: true, key: m.key, value: m.value.slice(0, MAX_PREVIEW_CHARS) } : { found: false, key }
        }
        if (op === 'edit') {
          // Mirror the backend schema's `edit` operation: update an EXISTING memory's
          // value (no-op/create-if-absent differs from `save`'s upsert — only update
          // when the key already exists, consistent with the documented semantics).
          const key = String(args['key'] ?? '')
          const value = String(args['value'] ?? '')
          if (!key) return { error: 'key is required' }
          const existing = await mem.getMemory(accountId, key)
          if (!existing) return { found: false, key }
          await mem.putMemory(accountId, key, value.slice(0, 4096))
          return { ok: true, edited: key, value: value.slice(0, MAX_PREVIEW_CHARS) }
        }
        if (op === 'delete') {
          const key = String(args['key'] ?? '')
          await mem.deleteMemory(accountId, key)
          return { ok: true, deleted: key }
        }
        if (op === 'search') {
          const q = String(args['query'] ?? args['q'] ?? '').trim()
          if (!q) return { error: 'query is required' }
          const rows = (await mem.searchMemories(accountId, q)).slice(0, MAX_RESULTS)
          return rows.map((m) => ({ key: m.key, value: m.value.slice(0, MAX_PREVIEW_CHARS), updatedAt: m.updatedAt }))
        }
        if (op === 'list') {
          const rows = (await mem.listMemories(accountId)).slice(0, MAX_RESULTS)
          return rows.map((m) => ({ key: m.key, value: m.value.slice(0, MAX_PREVIEW_CHARS) }))
        }
        return { error: `unknown operation: ${op}` }
      }
      case 'conversation_search': {
        const q = String(args['query'] ?? args['q'] ?? '').trim()
        if (!q) return { error: 'query is required' }
        const rows = await msgs.listMessages(accountId, conversationId ?? accountId)
        const needle = q.toLowerCase()
        const hits = rows
          .filter((m) => m.content.toLowerCase().includes(needle) || (m.role === 'assistant' || m.role === 'user'))
          .filter((m) => m.content.toLowerCase().includes(needle))
          .slice(0, MAX_RESULTS)
        return hits.map((m) => ({
          conversationId: m.conversationId,
          role: m.role,
          preview: m.content.slice(0, MAX_PREVIEW_CHARS),
          createdAt: m.createdAt,
        }))
      }
      case 'historical_message_retrieval': {
        const q = String(args['query'] ?? args['q'] ?? '').trim()
        const limit = Math.max(1, Math.min(Number(args['limit'] ?? 25) || 25, MAX_RESULTS))
        // Retrieve the most recent messages in the active conversation (or all,
        // when no conversation is active) matching the query, newest first.
        const all = await msgs.listMessages(accountId, conversationId ?? accountId)
        const needle = q.toLowerCase()
        const matches = (needle
          ? all.filter((m) => m.content.toLowerCase().includes(needle))
          : all
        )
          .slice(-limit)
          .map((m) => ({
            role: m.role,
            content: m.content.slice(0, MAX_PREVIEW_CHARS),
            createdAt: m.createdAt,
          }))
        return matches
      }
      case 'get_task_plan': {
        const res = await engine.getPlan(accountId, conversationId ?? '')
        // Return a CONCISE, structured summary for model context (not the whole DB).
        if (!res.plan) return { error: 'no task plan for this conversation' }
        return summarizePlan(res.plan)
      }
      case 'create_task_plan': {
        if (!conversationId) return { error: 'no active conversation for a task plan' }
        const tasksIn = Array.isArray(args['tasks']) ? (args['tasks'] as Record<string, unknown>[]) : []
        if (tasksIn.length === 0) return { error: 'plan requires at least one task' }
        // Resolve model temp-key dependencies to indices in the input array, then
        // let the engine assign real ids (atomic + graph-validated).
        const keyToIdx = new Map<string, number>()
        tasksIn.forEach((t, i) => {
          if (typeof t['key'] === 'string') keyToIdx.set(t['key'] as string, i)
        })
        const tasks = tasksIn.map((t) => ({
          title: String(t['title'] ?? '').trim(),
          description: t['description'] ? String(t['description']) : undefined,
          completionCriteria: t['completion_criteria'] ? String(t['completion_criteria']) : undefined,
          dependencies: Array.isArray(t['dependencies'])
            ? (t['dependencies'] as string[]).map((k) => keyToIdx.get(k) ?? -1).filter((n) => n >= 0)
            : undefined,
        }))
        const res = await engine.createTaskPlan(accountId, conversationId, {
          title: String(args['title'] ?? '').trim(),
          objective: String(args['objective'] ?? '').trim(),
          rationale: args['rationale'] ? String(args['rationale']) : undefined,
          tasks,
        })
        // Idempotency: a live plan already exists → return its actual state.
        if (!res.ok && res.plan) return { error: res.error ?? 'plan exists', plan: summarizePlan(res.plan) }
        if (!res.ok || !res.plan) return { error: res.error ?? 'could not create plan' }
        notify(true)
        return { ok: true, plan: summarizePlan(res.plan) }
      }
      case 'update_task': {
        const planId = String(args['plan_id'] ?? '')
        const taskId = String(args['task_id'] ?? '')
        const to = String(args['to'] ?? '')
        const expectedVersion = args['expected_version'] !== undefined ? Number(args['expected_version']) : undefined
        const res = await engine.updateTask(accountId, planId, taskId, to as import('./storage/interface').TaskStatus, {
          result: args['result'] ? String(args['result']) : undefined,
          expectedVersion,
        })
        if (!res.ok || !res.plan) return { error: res.error ?? 'update failed' }
        notify(true)
        return { ok: true, plan: summarizePlan(res.plan) }
      }
      case 'complete_task': {
        const planId = String(args['plan_id'] ?? '')
        const taskId = String(args['task_id'] ?? '')
        // Completion must carry a real summary/evidence (Part 2: no bare completion).
        const summary = args['summary'] ? String(args['summary']) : ''
        if (!summary.trim()) return { error: 'completion requires a summary/evidence of what was done' }
        const res = await engine.updateTask(accountId, planId, taskId, 'completed', { result: summary })
        if (!res.ok || !res.plan) return { error: res.error ?? 'could not complete task' }
        notify(true)
        return { ok: true, plan: summarizePlan(res.plan) }
      }
      case 'revise_task_plan': {
        const planId = String(args['plan_id'] ?? '')
        const expectedVersion = Number(args['expected_version'] ?? 0)
        const addTasksIn = Array.isArray(args['add_tasks']) ? (args['add_tasks'] as Record<string, unknown>[]) : []
        const keyToIdx = new Map<string, number>()
        addTasksIn.forEach((t, i) => { if (typeof t['key'] === 'string') keyToIdx.set(t['key'] as string, i) })
        const addTasks = addTasksIn.map((t) => ({
          title: String(t['title'] ?? '').trim(),
          description: t['description'] ? String(t['description']) : undefined,
          completionCriteria: t['completion_criteria'] ? String(t['completion_criteria']) : undefined,
          dependencies: Array.isArray(t['dependencies'])
            ? (t['dependencies'] as string[]).map((k) => keyToIdx.get(k) ?? -1).filter((n) => n >= 0)
            : undefined,
        }))
        const res = await engine.reviseTaskPlan(accountId, planId, {
          addTasks,
          expectedVersion,
          title: args['title'] ? String(args['title']) : undefined,
        })
        if (!res.ok || !res.plan) return { error: res.error ?? 'could not revise plan' }
        notify(true)
        return { ok: true, plan: summarizePlan(res.plan) }
      }
      case 'cancel_task_plan': {
        const planId = String(args['plan_id'] ?? '')
        const res = await engine.cancelPlan(accountId, planId)
        if (!res.ok || !res.plan) return { error: res.error ?? 'could not cancel plan' }
        notify(true)
        return { ok: true, plan: summarizePlan(res.plan) }
      }
      case 'begin_task_execution': {
        // Register a turn-scoped EXECUTION CONTRACT. This does NOT run any task —
        // it tells the model exactly what work is outstanding so it can then drive
        // update_task/complete_task. The host uses the contract to detect a
        // false-completion: if the turn ends with requested work still unfinished
        // (and no blocker/user-input requirement), it is surfaced as incomplete.
        if (!conversationId) return { error: 'no active conversation for task execution' }
        const planRes = await engine.getPlan(accountId, conversationId)
        if (!planRes.plan) return { error: 'no task plan for this conversation' }
        const plan = planRes.plan
        // Scope: explicit task ids if given, otherwise all not-yet-terminal work.
        const requestedIds = Array.isArray(args['task_ids'])
          ? (args['task_ids'] as unknown[]).filter((v): v is string => typeof v === 'string')
          : []
        const inScope = (requestedIds.length === 0)
          ? plan.tasks
          : plan.tasks.filter((t) => requestedIds.includes(t.id))
        // "Ready" = actionable now (status ready, OR queued whose dependencies are all met).
        const readyIds = new Set(engine.readyTasks(plan).map((t) => t.id))
        const byStatus = {
          ready: inScope.filter((t) => readyIds.has(t.id)),
          inProgress: inScope.filter((t) => t.status === 'in_progress' || t.status === 'reviewing'),
          blocked: inScope.filter((t) => t.status === 'blocked' || t.status === 'failed'),
          waitingUser: inScope.filter((t) => t.status === 'waiting_user'),
          queued: inScope.filter((t) => t.status === 'queued' && !readyIds.has(t.id)),
          completed: inScope.filter((t) => t.status === 'completed'),
        }
        // Turn-scoped contract id (unique per call).
        const contractId = `exec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const contract = {
          id: contractId,
          planId: plan.id,
          requestedTaskIds: requestedIds.length > 0 ? requestedIds : undefined,
        }
        opts?.onExecutionContract?.(contract)
        return {
          ok: true,
          execution_contract_id: contractId,
          plan_status: engine.planStatusFromTasks(plan),
          scope: requestedIds.length > 0 ? requestedIds : 'all_remaining',
          ready: byStatus.ready.map((t) => ({ id: t.id, title: t.title, dependencies: t.dependencies })),
          in_progress: byStatus.inProgress.map((t) => ({ id: t.id, title: t.title })),
          blocked: byStatus.blocked.map((t) => ({ id: t.id, title: t.title, reason: t.result })),
          waiting_on_user: byStatus.waitingUser.map((t) => ({ id: t.id, title: t.title })),
          queued: byStatus.queued.map((t) => ({ id: t.id, title: t.title })),
          already_completed: byStatus.completed.map((t) => ({ id: t.id, title: t.title })),
          instruction:
            'Begin executing. You are now under an execution CONTRACT: complete every in-scope task (update_task to in_progress, perform the work, then complete_task with concrete evidence) before producing your final answer. Do NOT finish mid-plan except when every in-scope task is terminal (completed/blocked/waiting_user with a concrete question) or you deliver a genuinely substantive summary of what was and was not done and why. A bare "I will activate / computing statistics now" line followed by a stop is BROKEN — keep working through the remaining tasks or report a concrete blocker; never just stop silently.',
        }
      }
      case 'create_document': {
        // Persistent document workspace: store the document locally so the agent
        // and subagents can read/edit it in place. Returns a stable name + metadata
        // (content is kept in the browser; a bounded preview goes back to the model).
        if (!conversationId) return { error: 'no active conversation for a document' }
        const name = String(args['name'] ?? '').trim()
        const content = String(args['content'] ?? '')
        if (!name) return { error: 'document name is required' }
        // The model picks the file type. `kind` may be html/markdown/text, or any
        // text extension (json, css, csv, py, ts, yaml, ...) — we accept it as-is
        // so the browser can preview/edit/download the raw content; no server
        // generation needed. Binary containers (pdf/docx/zip/images) produced as
        // raw text would be mojibake — the note below steers the model to text.
        const rawKind = String(args['kind'] ?? '')
        const kind = (rawKind || name.split('.').pop() || 'text') as docs.DocumentKind
        if (content.length > 512 * 1024) return { error: 'document too large (max 512 KB)' }
        const existing = await docs.getDocument(accountId, name, conversationId)
        const now = Date.now()
        const doc: docs.LocalDocument = {
          id: existing?.id ?? newId(),
          accountId,
          conversationId,
          name,
          kind,
          content,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        }
        await docs.putDocument(doc)
        // Artifact-level verification: a real, grounded check of the page the
        // model just authored, scored like the script-disabled preview. When the
        // page would hide content or break without JS, surface a concrete verdict
        // so the model fixes it on the next loop pass (not a generic nudge).
        const artifact = checkArtifact(doc.kind, doc.content)
        return {
          ok: true,
          name: doc.name,
          kind: doc.kind,
          id: doc.id,
          size: content.length,
          created: existing == null,
          preview_html: kind === 'html' ? content.slice(0, 500) : undefined,
          artifact_check: artifact.warning,
          note: 'Document stored in the workspace. Prefer this over pasting large content into the chat — you and subagents can read_document / edit_document it in place; you do not need to recreate or re-embed it.',
        }
      }
      case 'read_document': {
        if (!conversationId) return { error: 'no active conversation for a document' }
        const name = String(args['name'] ?? '').trim()
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) return { error: `document not found: ${name}` }
        const artifactRead = checkArtifact(doc.kind, doc.content)
        return { ok: true, name: doc.name, kind: doc.kind, content: doc.content, artifact_check: artifactRead.warning }
      }
      case 'edit_document': {
        if (!conversationId) return { error: 'no active conversation for a document' }
        // TARGETED edit: replace one exact substring with another (in place).
        const name = String(args['name'] ?? '').trim()
        const search = String(args['search'] ?? '')
        const replace = String(args['replace'] ?? '')
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) return { error: `document not found: ${name}` }
        if (!search) return { error: 'edit_document requires a non-empty search text' }
        const count = doc.content.split(search).length - 1
        if (count !== 1) {
          return { error: `"${search.slice(0, 60)}" must appear exactly once (found ${count}) — adjust your search text` }
        }
        doc.content = doc.content.replace(search, replace)
        doc.updatedAt = Date.now()
        await docs.putDocument(doc)
        const artifactEdited = checkArtifact(doc.kind, doc.content)
        return { ok: true, name: doc.name, new_size: doc.content.length, artifact_check: artifactEdited.warning }
      }
      default:
        return { error: `unknown local tool: ${req.tool_id}` }
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** A concise, structured plan summary for the model (never the whole DB). */
function summarizePlan(plan: import('./storage/taskPlans').TaskPlanRecord) {
  return {
    id: plan.id,
    title: plan.title,
    // Derive the real overall status from the tasks (a just-created plan's
    // stored status is 'draft' until work actually begins on a task).
    status: engine.planStatusFromTasks(plan),
    version: plan.version,
    objective: plan.objective,
    tasks: plan.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      dependencies: t.dependencies,
      result: t.result ? String(t.result).slice(0, MAX_PREVIEW_CHARS) : undefined,
    })),
  }
}