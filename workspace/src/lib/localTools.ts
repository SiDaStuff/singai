import { preferenceTurn, unsafeMemory } from './memoryPolicy'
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
import * as artifacts from './artifactTools'
import { newId, type LocalMessage } from './storage/interface'
import { checkArtifact } from './artifactCheck'
import { isWebsite } from './artifactPreview'
import {
  setLocalToolHandler,
  postToolResult,
  type LocalToolRequest,
} from './api'

const MAX_RESULTS = 25
const MAX_PREVIEW_CHARS = 200

// Lazy Pyodide loader for the `run_python` tool. Pyodide runs Python in
// the browser via WebAssembly; it loads once from its CDN (no bundling, no
// server, no network access for the executed code) and is reused across calls.
// The global API is untyped, so we keep the minimal surface we use.
let _pyodidePromise: Promise<PyodideLike> | null = null
interface PyodideLike {
  runPythonAsync(code: string, opts?: Record<string, unknown>): Promise<unknown>
  toPy(value: unknown): unknown
  globals: {
    dict(): Record<string, unknown>
    get(name: string): PyGlobalsValue
    set(name: string, value: unknown): void
  }
}
interface PyGlobalsValue {
  callmethod(name: string, ...args: unknown[]): { toString(): string }
}
async function getPyodide(): Promise<PyodideLike> {
  if (!_pyodidePromise) {
    _pyodidePromise = (async () => {
      // Loaded at runtime from jsdelivr; an exact pinned version for safety.
      const src = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js'
      await import(/* @vite-ignore */ src)
      const mod = window as unknown as { loadPyodide(opts?: Record<string, unknown>): Promise<PyodideLike> }
      return mod.loadPyodide()
    })()
  }
  return _pyodidePromise
}
/** Max characters of document content returned by a single `read_document` call.
 *  Documents can be up to 512 KB; returning that in one tool message overflows the
 *  model's context window, so reads are paged via `offset`/`next_offset`. */
const MAX_DOC_READ_CHARS = 40_000
const MAX_LOCAL_RESULT_BYTES = 128 * 1024

/** Snap a UTF-16 index forward off a lone low surrogate so a paged document
 *  window never starts in the middle of an astral character. */
function snapForward(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index
  const code = text.charCodeAt(index)
  if (code < 0xdc00 || code > 0xdfff) return index
  const prev = text.charCodeAt(index - 1)
  return prev >= 0xd800 && prev <= 0xdbff ? index + 1 : index
}

/** Snap a UTF-16 end index backward off a high surrogate so the window never ends
 *  mid-character (which would emit a broken lone surrogate to the model). */
function snapBackward(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index
  const prev = text.charCodeAt(index - 1)
  return prev >= 0xd800 && prev <= 0xdbff ? index - 1 : index
}

/** Recent messages across ALL of this account's conversations (newest first), so
 *  `conversation_search` / `historical_message_retrieval` actually search past
 *  conversations instead of only the active one. Reads stay local and
 *  account-scoped; only bounded matches ever leave the browser. */
async function collectAccountMessages(accountId: string): Promise<LocalMessage[]> {
  return msgs.listAccountMessages(accountId)
}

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
  onTaskPlanChanged?: (conversationId: string, newWork?: boolean) => void,
  onExecutionContract?: (contract: ExecutionContract) => void,
  memoryAllowed: () => boolean = () => true,
  sourceTurn = '',
): void {
  setLocalToolHandler(async (req: LocalToolRequest) => {
    if (req.tool_id === 'personal_memory' && !memoryAllowed()) {
      await postToolResult(req.request_id, { error: 'Personalization is off.' })
      return
    }
    // A tool call is model output. Require evidence from this turn before
    // allowing it to turn a one-off request into cross-chat context.
    if (req.tool_id === 'personal_memory' && ['save', 'set', 'edit'].includes(String(req.args?.operation)) && !preferenceTurn(sourceTurn)) {
      await postToolResult(req.request_id, { error: 'Only save a lasting preference stated by the user in this turn.' })
      return
    }
    const result = await executeLocalTool(accountId, conversationId ?? undefined, req, {
      onTaskPlanChanged,
      onExecutionContract,
    })
    // Delivery retries the same result only; a persistent failure ends the owning stream.
    await postToolResult(req.request_id, result)
  })
}

/** Disable the bridge (e.g. on logout). */
export function disableLocalToolBridge(): void {
  setLocalToolHandler(null)
}

/** Verification is advisory. A metadata read failure after a successful save
 * must never turn it into a failed write or trigger a duplicate operation. */
async function reviewSavedFile(doc: docs.LocalDocument) {
  const prompts: string[] = []
  if (isWebsite(doc)) {
    try {
      const rows = await msgs.listMessages(doc.accountId, doc.conversationId)
      for (const message of rows.filter((row) => row.role === 'user').slice(-8)) prompts.push(message.content.slice(0, 4000))
    } catch { /* The standalone structural checks below still run. */ }
  }
  return checkArtifact(doc.kind, doc.content, prompts)
}

/** Validate + execute a local tool. Returns a JSON-serializable result. Bounded,
 *  account-scoped, never includes unrelated content. Exported for testing. */
export async function executeLocalTool(
  accountId: string,
  conversationId: string | undefined,
  req: LocalToolRequest,
  opts?: {
    onTaskPlanChanged?: (conversationId: string, newWork?: boolean) => void
    onExecutionContract?: (contract: ExecutionContract) => void
  },
): Promise<unknown> {
  const args = req.args ?? {}
  // Signal plan changes to the host UI (TaskPanel re-reads the live plan).
  const notify = (ok: boolean, newWork = false) => {
    if (ok && conversationId) opts?.onTaskPlanChanged?.(conversationId, newWork)
  }
  try {
    switch (req.tool_id) {
      case 'personal_memory': {
        const op = String(args['operation'] ?? 'search')
        if (op === 'save' || op === 'set') {
          const key = String(args['key'] ?? '')
          const value = String(args['value'] ?? '')
          if (!key) return { error: 'key is required' }
          if (unsafeMemory(key, value)) return { error: 'Keep project and task details in this conversation. Only durable, non-sensitive personal preferences can be saved.' }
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
          if (unsafeMemory(key, value)) return { error: 'Keep project and task details in this conversation. Only durable, non-sensitive personal preferences can be saved.' }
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
        const needle = q.toLowerCase()
        const rows = await collectAccountMessages(accountId)
        const hits = rows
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
        // Retrieve the most recent messages ACROSS the account's conversations
        // (the tool is advertised as "retrieve past messages"), newest first.
        const all = await collectAccountMessages(accountId)
        const needle = q.toLowerCase()
        const matches = (needle
          ? all.filter((m) => m.content.toLowerCase().includes(needle))
          : all
        )
          .slice(-limit)
          .map((m) => ({
            conversationId: m.conversationId,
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
        if (!res.ok && res.plan) return { ok: true, resumed: true, plan: summarizePlan(res.plan), instruction: 'A plan already exists for this conversation. Resume it using these current task IDs and statuses; do not create another plan.' }
        if (!res.ok || !res.plan) return { error: res.error ?? 'could not create plan' }
        notify(true, true)
        return {
          ok: true,
          plan: summarizePlan(res.plan),
          instruction: 'Planning is recorded, but no work has run yet. If the user asked you to perform the work, call begin_task_execution once. Do the work, then call complete_task directly from ready with a verified summary. Group related results in also_completed in dependency order. Do not stop at creating the plan. If the user requested only a plan, present it without executing.',
        }
      }
      case 'update_task':
      case 'complete_task': {
        if (!conversationId) return { error: 'No active conversation' }
        const completing = req.tool_id === 'complete_task'
        const to = completing ? 'completed' : String(args['to'] ?? '') as import('./storage/interface').TaskStatus
        const extra = args['also_completed'] === undefined ? [] : args['also_completed']
        if (!Array.isArray(extra) || (!completing && extra.length) || extra.length > 31 ||
            extra.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
          return { error: 'Use complete_task with up to 31 additional task_id and summary pairs in also_completed.' }
        }
        const changes = [args, ...extra].map((item: Record<string, unknown>) => ({
          taskId: String(item['task_id'] ?? ''),
          to,
          result: (completing ? ['summary', 'result', 'evidence'] : ['result', 'summary', 'evidence'])
            .map(key => item[key]).find((v): v is string => typeof v === 'string' && !!v.trim()),
        }))
        const res = await engine.updateTasks(accountId, String(args['plan_id'] ?? ''), changes, {
          conversationId,
          expectedVersion: args['expected_version'] !== undefined ? Number(args['expected_version']) : undefined,
        })
        if (!res.ok || !res.plan) return { error: res.error ?? 'update failed' }
        if (res.changed) notify(true, !!res.completed?.length)
        return { ok: true, plan: summarizePlan(res.plan), completed: res.completed, changed: res.changed }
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
        notify(true, true)
        return { ok: true, plan: summarizePlan(res.plan) }
      }
      case 'cancel_task_plan': {
        const planId = String(args['plan_id'] ?? '')
        const res = await engine.cancelPlan(accountId, planId)
        if (!res.ok || !res.plan) return { error: res.error ?? 'could not cancel plan' }
        notify(true)
        return { ok: true, plan: summarizePlan(res.plan) }
      }
      case 'clear_task_plan': {
        // Delete the whole task list. Resolve the plan id (explicit, or the
        // conversation's current plan when omitted).
        let planId = String(args['plan_id'] ?? '')
        if (!planId && conversationId) {
          const latest = await engine.getPlan(accountId, conversationId)
          planId = latest.plan?.id ?? ''
        }
        if (!planId) return { error: 'no task plan to clear' }
        const res = await engine.clearPlan(accountId, planId)
        if (!res.ok) return { error: res.error ?? 'could not clear task plan' }
        notify(true)
        return { ok: true, cleared: planId }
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
        if (args['plan_id'] !== plan.id) return { error: 'plan does not belong to the current conversation; call get_task_plan' }
        // Scope: explicit task ids if given, otherwise all not-yet-terminal work.
        const requestedIds = Array.isArray(args['task_ids'])
          ? (args['task_ids'] as unknown[]).filter((v): v is string => typeof v === 'string')
          : []
        if (requestedIds.some((id) => !plan.tasks.some((t) => t.id === id))) {
          return { error: 'execution scope contains an unknown task; call get_task_plan' }
        }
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
          plan: summarizePlan(plan),
          plan_status: engine.planStatusFromTasks(plan),
          scope: requestedIds.length > 0 ? requestedIds : 'all_remaining',
          ready: byStatus.ready.map((t) => ({ id: t.id, title: t.title, dependencies: t.dependencies })),
          in_progress: byStatus.inProgress.map((t) => ({ id: t.id, title: t.title })),
          blocked: byStatus.blocked.map((t) => ({ id: t.id, title: t.title, reason: t.result })),
          waiting_on_user: byStatus.waitingUser.map((t) => ({ id: t.id, title: t.title })),
          queued: byStatus.queued.map((t) => ({ id: t.id, title: t.title })),
          already_completed: byStatus.completed.map((t) => ({ id: t.id, title: t.title })),
          instruction:
            'Execution contract active for this scope. Complete feasible tasks: call complete_task directly from ready after verification with plan_id, task_id and summary. Include related results in also_completed in dependency order. Skip routine in_progress updates. Mark blocked or waiting_user only with a concrete blocker or question. Before finishing, complete remaining feasible work and accurately report anything unresolved.',
        }
      }
      case 'create_document': {
        // Persistent document workspace: store the document locally so the agent
        // and subagents can read/edit it in place. Returns a stable name + metadata
        // (content is kept in the browser; a bounded preview goes back to the model).
        if (!conversationId) return { error: 'no active conversation for a document' }
        const name = String(args['name'] ?? '').trim()
        if (!name) return { error: 'document name is required' }
        if (typeof args['content'] !== 'string') return { error: 'create_document requires a string "content" containing the complete document' }
        const content = args['content']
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
        const artifact = await reviewSavedFile(doc)
        return {
          ok: true,
          name: doc.name,
          kind: doc.kind,
          id: doc.id,
          size: content.length,
          created: existing == null,
          preview_html: kind === 'html' ? content.slice(0, 500) : undefined,
          artifact_check: artifact.warning,
          note: 'The complete content was saved. A short preview or a paged read does not mean the saved document was truncated. Use edit_document only for actual revisions; create_document with the same name replaces the entire file, it does not append chunks.',
        }
      }
      case 'read_document': {
        if (!conversationId) return { error: 'no active conversation for a document' }
        const name = String(args['name'] ?? '').trim()
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) {
          const available = await docs.listConversationDocuments(accountId, conversationId)
          const names = available.map((d) => d.name)
          return {
            error: `document not found: ${name}`,
            ...(names.length > 0
              ? { available_documents: names.slice(0, MAX_RESULTS) }
              : { hint: 'No documents exist in this conversation yet — call create_document first.' }),
          }
        }
        // Bound what goes back to the model: a document may be up to 512 KB, and
        // dumping that into one tool message overflows the context window and makes
        // the whole turn fail. Return a paged window plus explicit paging metadata
        // so the model can fetch the rest instead of guessing.
        const total = doc.content.length
        const rawOffset = Math.max(0, Math.min(Number(args['offset'] ?? 0) || 0, total))
        const limit = Math.max(
          1,
          Math.min(Number(args['limit'] ?? MAX_DOC_READ_CHARS) || MAX_DOC_READ_CHARS, MAX_DOC_READ_CHARS),
        )
        const offset = snapForward(doc.content, rawOffset)
        let end = snapBackward(doc.content, Math.min(offset + limit, total))
        // Boundary snapping can shrink the window to nothing (e.g. `limit: 1` landing
        // inside an astral character). Advance exactly one whole code point: an empty
        // page would make the model loop forever.
        if (end <= offset) {
          const cp = doc.content.codePointAt(offset) ?? 0
          end = Math.min(offset + (cp > 0xffff ? 2 : 1), total)
        }
        const artifactRead = checkArtifact(doc.kind, doc.content)
        const page = () => ({
          ok: true,
          name: doc.name,
          kind: doc.kind,
          content: doc.content.slice(offset, end),
          total_chars: total,
          offset,
          returned_chars: end - offset,
          truncated: end < total,
          ...(end < total
            ? {
                next_offset: end,
                hint: 'Only this read is paged; the complete document is stored. Call read_document with next_offset to read more. Do not recreate the file to recover a read preview.',
              }
            : {}),
          artifact_check: artifactRead.warning,
        })
        let result = page()
        const encoder = new TextEncoder()
        // JSON escapes and UTF-8 can exceed the bridge's byte cap even when
        // the character window fits. Shrink the read, never the stored file.
        while (encoder.encode(JSON.stringify(result)).length > MAX_LOCAL_RESULT_BYTES) {
          if (end - offset <= 2) return { error: 'document metadata exceeds the tool result size limit' }
          end = snapBackward(doc.content, offset + Math.floor((end - offset) / 2))
          result = page()
        }
        return result
      }
      case 'edit_document': {
        if (!conversationId) return { error: 'no active conversation for a document' }
        // TARGETED edit: replace one exact substring with another (in place).
        const name = String(args['name'] ?? '').trim()
        const search = String(args['search'] ?? '')
        // Deleting text is expressed by an EXPLICIT empty string. A missing
        // `replace` used to be treated the same as "" — so a model that forgot the
        // argument silently deleted the matched text. Require the key to be present.
        if (typeof args['replace'] !== 'string') {
          return {
            error:
              'edit_document requires "replace". Pass the new text, or an explicit empty string "" to delete the matched text.',
          }
        }
        const replace = args['replace']
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) {
          const available = await docs.listConversationDocuments(accountId, conversationId)
          const names = available.map((d) => d.name)
          return {
            error: `document not found: ${name}`,
            ...(names.length > 0
              ? { available_documents: names.slice(0, MAX_RESULTS) }
              : { hint: 'No documents exist in this conversation yet — call create_document first.' }),
          }
        }
        if (!search) return { error: 'edit_document requires a non-empty search text' }
        const count = doc.content.split(search).length - 1
        if (count !== 1) {
          return {
            error: `"${search.slice(0, 60)}" must appear exactly once (found ${count}) — adjust your search text`,
            // The usual cause is whitespace: the document was created with different
            // indentation, or the search spans a line break. Point at it directly
            // instead of making the model guess.
            ...(count > 1
              ? { hint: 'Include more surrounding context so the searched text is unique.' }
              : { hint: 'Copy the exact text from read_document, including whitespace and line breaks.' }),
          }
        }
        doc.content = doc.content.replace(search, () => replace)
        doc.updatedAt = Date.now()
        await docs.putDocument(doc)
        const artifactEdited = await reviewSavedFile(doc)
        return { ok: true, name: doc.name, new_size: doc.content.length, artifact_check: artifactEdited.warning }
      }
      // ---------------- ARTIFACTS (renamed + expanded workspace) ----------------
      // `artifact_*` tools operate on the SAME persistent store and underlying
      // records as the legacy `*_document` tools (a document IS an artifact; the
      // two names read/write the same file). They add targeted section tooling:
      // list_artifact_sections / view_artifact_section / edit_artifact_section.
      case 'create_artifact': {
        if (!conversationId) return { error: 'no active conversation for an artifact' }
        const name = String(args['name'] ?? '').trim()
        if (!name) return { error: 'artifact name is required' }
        if (typeof args['content'] !== 'string') return { error: 'create_artifact requires a string "content" containing the complete artifact' }
        const content = args['content']
        const rawKind = String(args['kind'] ?? '')
        const kind = (rawKind || name.split('.').pop() || 'text') as docs.DocumentKind
        if (content.length > 512 * 1024) return { error: 'artifact too large (max 512 KB)' }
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
        const artifact = await reviewSavedFile(doc)
        return {
          ok: true,
          name: doc.name,
          kind: doc.kind,
          id: doc.id,
          size: content.length,
          created: existing == null,
          sections: artifacts.indexArtifactSections(content).slice(0, MAX_RESULTS),
          preview_text: content.slice(0, 500),
          artifact_check: artifact.warning,
          note: 'The complete content was saved. A short preview or a paged read does not mean the saved artifact was truncated. Use edit_artifact for actual revisions; create_artifact with the same name replaces the entire file, it does not append chunks.',
        }
      }
      case 'read_artifact': {
        if (!conversationId) return { error: 'no active conversation for an artifact' }
        const name = String(args['name'] ?? '').trim()
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) {
          const available = await docs.listConversationDocuments(accountId, conversationId)
          const names = available.map((d) => d.name)
          return {
            error: `artifact not found: ${name}`,
            ...(names.length > 0
              ? { available_artifacts: names.slice(0, MAX_RESULTS) }
              : { hint: 'No artifacts exist in this conversation yet — call create_artifact first.' }),
          }
        }
        const total = doc.content.length
        const rawOffset = Math.max(0, Math.min(Number(args['offset'] ?? 0) || 0, total))
        const limit = Math.max(
          1,
          Math.min(Number(args['limit'] ?? MAX_DOC_READ_CHARS) || MAX_DOC_READ_CHARS, MAX_DOC_READ_CHARS),
        )
        const offset = snapForward(doc.content, rawOffset)
        let end = snapBackward(doc.content, Math.min(offset + limit, total))
        if (end <= offset) {
          const cp = doc.content.codePointAt(offset) ?? 0
          end = Math.min(offset + (cp > 0xffff ? 2 : 1), total)
        }
        const artifactRead = checkArtifact(doc.kind, doc.content)
        const page = () => ({
          ok: true,
          name: doc.name,
          kind: doc.kind,
          content: doc.content.slice(offset, end),
          total_chars: total,
          offset,
          returned_chars: end - offset,
          truncated: end < total,
          ...(end < total
            ? {
                next_offset: end,
                hint: 'Only this read is paged; the complete artifact is stored. Call read_artifact with next_offset to read more. Do not recreate the file to recover a read preview.',
              }
            : {}),
          artifact_check: artifactRead.warning,
        })
        let result = page()
        const encoder = new TextEncoder()
        while (encoder.encode(JSON.stringify(result)).length > MAX_LOCAL_RESULT_BYTES) {
          if (end - offset <= 2) return { error: 'artifact metadata exceeds the tool result size limit' }
          end = snapBackward(doc.content, offset + Math.floor((end - offset) / 2))
          result = page()
        }
        return result
      }
      case 'edit_artifact': {
        if (!conversationId) return { error: 'no active conversation for an artifact' }
        const name = String(args['name'] ?? '').trim()
        const search = String(args['search'] ?? '')
        if (typeof args['replace'] !== 'string') {
          return {
            error:
              'edit_artifact requires "replace". Pass the new text, or an explicit empty string "" to delete the matched text.',
          }
        }
        const replace = args['replace']
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) {
          const available = await docs.listConversationDocuments(accountId, conversationId)
          const names = available.map((d) => d.name)
          return {
            error: `artifact not found: ${name}`,
            ...(names.length > 0
              ? { available_artifacts: names.slice(0, MAX_RESULTS) }
              : { hint: 'No artifacts exist in this conversation yet — call create_artifact first.' }),
          }
        }
        // Delete text requires an EXPLICIT empty string (a missing replace must not
        // silently delete). This mirrors the legacy edit_document contract.
        const count = doc.content.split(search).length - 1
        if (count !== 1) {
          return {
            error: `"${search.slice(0, 60)}" must appear exactly once (found ${count}) — adjust your search text`,
            ...(count > 1
              ? { hint: 'Include more surrounding context so the searched text is unique.' }
              : { hint: 'Copy the exact text from read_artifact or view_artifact_section, including whitespace and line breaks.' }),
          }
        }
        doc.content = doc.content.replace(search, () => replace)
        doc.updatedAt = Date.now()
        await docs.putDocument(doc)
        const artifactEdited = await reviewSavedFile(doc)
        return { ok: true, name: doc.name, new_size: doc.content.length, artifact_check: artifactEdited.warning }
      }
      case 'list_artifact_sections': {
        if (!conversationId) return { error: 'no active conversation for an artifact' }
        const name = String(args['name'] ?? '').trim()
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) {
          const available = await docs.listConversationDocuments(accountId, conversationId)
          const names = available.map((d) => d.name)
          return {
            error: `artifact not found: ${name}`,
            ...(names.length > 0
              ? { available_artifacts: names.slice(0, MAX_RESULTS) }
              : { hint: 'No artifacts exist in this conversation yet — call create_artifact first.' }),
          }
        }
        const sections = artifacts.indexArtifactSections(doc.content)
        return {
          ok: true,
          name: doc.name,
          kind: doc.kind,
          total_chars: doc.content.length,
          total_lines: doc.content.split('\n').length,
          section_count: sections.length,
          sections: sections.map((s) => ({
            title: s.title.slice(0, 120),
            start_line: s.startLine,
            end_line: s.endLine,
            start_char: s.startChar,
            char_count: s.endChar - s.startChar,
          })),
        }
      }
      case 'view_artifact_section': {
        if (!conversationId) return { error: 'no active conversation for an artifact' }
        const name = String(args['name'] ?? '').trim()
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) {
          const available = await docs.listConversationDocuments(accountId, conversationId)
          const names = available.map((d) => d.name)
          return {
            error: `artifact not found: ${name}`,
            ...(names.length > 0
              ? { available_artifacts: names.slice(0, MAX_RESULTS) }
              : { hint: 'No artifacts exist in this conversation yet — call create_artifact first.' }),
          }
        }
        const section = String(args['section'] ?? '')
        // A paging cursor: when the previous page set `next_offset`, re-enter with
        // that cursor to read on; the section restriction still applies.
        const explicitFrom = Number(args['from_char'] ?? args['offset'] ?? NaN)
        let start: number
        let end: number
        if (section) {
          const idx = artifacts.indexArtifactSections(doc.content).find((s) => s.title === section)
          if (idx) {
            start = idx.startChar
            end = idx.endChar
          } else {
            return {
              error: `section "${section.slice(0, 80)}" not found. Call list_artifact_sections for the available sections.`,
            }
          }
        } else {
          const startLine = Math.max(1, Number(args['start_line'] ?? 1) || 1)
          const rawEnd = Number(args['end_line'] ?? 0) || startLine
          const range = artifacts.lineRangeChars(doc.content, startLine, rawEnd)
          start = range.start
          end = range.end
        }
        if (!Number.isNaN(explicitFrom) && explicitFrom > start && explicitFrom < end) {
          start = Math.floor(explicitFrom)
        }
        // Page a long section.
        const limit = Math.max(1, Math.min(Number(args['limit'] ?? 30_000) || 30_000, 30_000))
        const sliceStart = snapForward(doc.content, start)
        let sliceEnd = snapBackward(doc.content, Math.min(sliceStart + limit, end))
        if (sliceEnd <= sliceStart) {
          const cp = doc.content.codePointAt(sliceStart) ?? 0
          sliceEnd = Math.min(sliceStart + (cp > 0xffff ? 2 : 1), end)
        }
        const page = () => ({
          ok: true,
          name: doc.name,
          section: section || undefined,
          start_line: (doc.content.slice(0, sliceStart).match(/\n/g)?.length ?? 0) + 1,
          content: doc.content.slice(sliceStart, sliceEnd),
          total_chars: end - start,
          offset: sliceStart,
          returned_chars: sliceEnd - sliceStart,
          truncated: sliceEnd < end,
          ...(sliceEnd < end ? { next_offset: sliceEnd, hint: 'Call view_artifact_section with the same section and from_char = next_offset to read the rest.' } : {}),
        })
        let result = page()
        const viewEncoder = new TextEncoder()
        while (viewEncoder.encode(JSON.stringify(result)).length > MAX_LOCAL_RESULT_BYTES) {
          if (sliceEnd - sliceStart <= 2) break
          sliceEnd = snapBackward(doc.content, sliceStart + Math.floor((sliceEnd - sliceStart) / 2))
          result = page()
        }
        return result
      }
      case 'edit_artifact_section': {
        if (!conversationId) return { error: 'no active conversation for an artifact' }
        const name = String(args['name'] ?? '').trim()
        const section = String(args['section'] ?? '')
        const search = String(args['search'] ?? '')
        if (typeof args['replace'] !== 'string') {
          return {
            error:
              'edit_artifact_section requires "replace". Pass the new text, or an explicit empty string "" to delete the matched text.',
          }
        }
        const replace = args['replace']
        const doc = await docs.getDocument(accountId, name, conversationId)
        if (!doc) {
          const available = await docs.listConversationDocuments(accountId, conversationId)
          const names = available.map((d) => d.name)
          return {
            error: `artifact not found: ${name}`,
            ...(names.length > 0
              ? { available_artifacts: names.slice(0, MAX_RESULTS) }
              : { hint: 'No artifacts exist in this conversation yet — call create_artifact first.' }),
          }
        }
        const sections = artifacts.indexArtifactSections(doc.content)
        const target = sections.find((s) => s.title === section)
        if (!target) {
          return {
            error: `section "${section.slice(0, 80)}" not found. Call list_artifact_sections for the available sections.`,
          }
        }
        const sectionText = doc.content.slice(target.startChar, target.endChar)
        // Tolerate common whitespace drift by normalizing both sides: collapse
        // runs of whitespace to single spaces, then do a single-space search. If
        // the found span sits within the section's raw range, map it back.
        const norm = (s: string) => s.replace(/\s+/g, ' ')
        const normSection = norm(sectionText)
        const normSearch = norm(search.trim())
        if (!normSearch) return { error: 'edit_artifact_section requires a non-empty search text' }
        const normCount = normSection.split(normSearch).length - 1
        if (normCount !== 1) {
          return {
            error: `"${search.slice(0, 60)}" must appear exactly once in section "${section.slice(0, 40)}" (found ${normCount}) — copy it from view_artifact_section`,
          }
        }
        // Rewrite the section text with the replacement applied. Section text and
        // search are both whitespace-normalized to single spaces, so the
        // replacement is likewise normalized; the surrounding file is untouched.
        const newSectionText = normSection.replace(normSearch, () => norm(replace))
        doc.content =
          doc.content.slice(0, target.startChar) + newSectionText + doc.content.slice(target.endChar)
        doc.updatedAt = Date.now()
        await docs.putDocument(doc)
        const artifactEdited = await reviewSavedFile(doc)
        return { ok: true, name: doc.name, new_size: doc.content.length, artifact_check: artifactEdited.warning }
      }
      case 'run_python': {
        const code = String(args['code'] ?? '')
        if (!code.trim()) return { error: 'code is required' }
        if (code.length > 20_000) return { error: 'code is too large' }
        const packages = Array.isArray(args['packages']) ? args['packages'].map(String).slice(0, 5) : []
        if (packages.some((name) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name))) return { error: 'packages must be valid PyPI package names' }
        const timeoutSeconds = Math.max(1, Math.min(60, Number(args['timeout_seconds']) || 20))
        const maxOutputChars = Math.max(1000, Math.min(20_000, Number(args['max_output_chars']) || 8000))
        try {
          const py = await getPyodide()
          // Uploaded files (folded server-side from this turn's decodable text
          // attachments) are made available to the script as an `uploads` dict
          // keyed by filename. The browser cannot read server memory, so the
          // backend already embedded the text into `_attachments`.
          const attachmentsArg = args['_attachments']
          const hasUploads = attachmentsArg && typeof attachmentsArg === 'object'
          const artifactRows = conversationId ? await docs.listConversationDocuments(accountId, conversationId) : []
          const artifactsArg = Object.fromEntries(artifactRows.slice(0, 20).map((doc) => [doc.name, doc.content.slice(0, 60_000)]))
          // Run against py.globals itself and read _so/_se/_PNGS back from the
          // SAME globals - prior versions created buffers in a separate dict but
          // read them from py.globals, so stdout/stderr always came back empty.
          const driver = `
import io as _io, contextlib as _cl, traceback as _tb, base64 as _b64, json as _json, time as _time, sys as _sys
_SO = _io.StringIO(); _SE = _io.StringIO()
_PNGS = []
def singai_render_png(data_b64):
    """Render a base64-encoded PNG inline in the chat (returns the data URL for use in the script)."""
    raw = _b64.b64decode(data_b64)
    _PNGS.append(data_b64)
    return "data:image/png;base64," + data_b64
try:
    uploads = _json.loads(_UPLOADS_JSON) if _UPLOADS_JSON else {}
    files_by_id = {item.get('id'): item for item in uploads.values() if isinstance(item, dict) and item.get('id')}
    uploads = {name: item.get('text', '') if isinstance(item, dict) else item for name, item in uploads.items()}
    artifacts = _json.loads(_ARTIFACTS_JSON) if _ARTIFACTS_JSON else {}
    _packages = _json.loads(_PACKAGES_JSON) if _PACKAGES_JSON else []
    if _packages:
        import micropip as _micropip
        await _micropip.install(_packages)
    _code = compile(_SRC, "<user>", "exec")
    _USER_GLOBALS = {"__name__": "__main__", "uploads": uploads, "files_by_id": files_by_id, "artifacts": artifacts}
    _deadline = _time.monotonic() + float(_TIMEOUT_SECONDS)
    def _timeout_trace(_frame, _event, _arg):
        if _time.monotonic() >= _deadline:
            raise TimeoutError(f"Python exceeded its {_TIMEOUT_SECONDS}s execution limit")
        return _timeout_trace
    with _cl.redirect_stdout(_SO), _cl.redirect_stderr(_SE):
        _sys.settrace(_timeout_trace)
        try:
            exec(_code, _USER_GLOBALS)
        finally:
            _sys.settrace(None)
except BaseException:
    _SE.write(_tb.format_exc())
`
          py.globals.set('_SRC', code)
          // Uploaded files arrive as `_attachments` (filename -> extracted text).
          // The browser cannot read server memory, so the backend folded the text
          // into the request. Pass them as a JSON string the driver parses into an
          // `uploads` dict (avoids constructing a PyProxy and matches the loose
          // PyodideLike typing).
          const uploadsJson = JSON.stringify(hasUploads ? attachmentsArg : {})
          py.globals.set('_UPLOADS_JSON', uploadsJson)
          py.globals.set('_ARTIFACTS_JSON', JSON.stringify(artifactsArg))
          py.globals.set('_PACKAGES_JSON', JSON.stringify(packages))
          py.globals.set('_TIMEOUT_SECONDS', timeoutSeconds)
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([py.runPythonAsync(driver), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Python exceeded its ${timeoutSeconds}s execution limit`)), timeoutSeconds * 1000) })])
          } finally { if (timer) clearTimeout(timer) }
          const stdoutGlobal = py.globals.get('_SO')
          const stderrGlobal = py.globals.get('_SE')
          const pngsGlobal = py.globals.get('_PNGS')
          const readPythonValue = (value: unknown) => {
            if (value && typeof value === 'object' && 'callmethod' in value && typeof (value as { callmethod?: unknown }).callmethod === 'function') {
              return String((value as PyGlobalsValue).callmethod('getvalue'))
            }
            return value == null ? '' : String(value)
          }
          let stdout = readPythonValue(stdoutGlobal)
          let stderr = readPythonValue(stderrGlobal)
          if (stdout.length + stderr.length > maxOutputChars) {
            const room = Math.max(0, maxOutputChars - stdout.length)
            stdout = stdout.slice(0, maxOutputChars)
            stderr = stderr.slice(0, room) + '\n[Python output truncated at the configured limit]'
          }
          // Collect any PNGs the script rendered via singai_render_png() into the
          // `images` result field - the SSE loop already emits these as `image`
          // events and MessageBubble renders them inline. Bound total size so the
          // combined result stays under the 128 KiB tool-result channel cap.
          const images: { b64_json: string; mime: string }[] = []
          let imagesBytes = 0
          const MAX_IMAGE_BYTES = 96 * 1024
          if (Array.isArray(pngsGlobal)) {
            for (const item of pngsGlobal.slice(0, 4)) {
              const b64 = String(item)
              if (b64 && imagesBytes + b64.length <= MAX_IMAGE_BYTES) {
                images.push({ b64_json: b64, mime: 'image/png' })
                imagesBytes += b64.length
              }
            }
          } else if (pngsGlobal && typeof pngsGlobal === 'object' && 'callmethod' in pngsGlobal && typeof (pngsGlobal as PyGlobalsValue).callmethod === 'function') {
            const len = Number(pngsGlobal.callmethod('__len__')?.toString?.() ?? 0)
            for (let i = 0; i < len && i < 4; i++) {
              const item = pngsGlobal.callmethod('__getitem__', i)
              const b64 = typeof item.toString === 'function' ? item.toString() : String(item)
              if (!b64) continue
              if (imagesBytes + b64.length > MAX_IMAGE_BYTES) {
                stderr += `\n[singai_render_png: skipped an image exceeding the ${MAX_IMAGE_BYTES} byte inline cap]`
                break
              }
              images.push({ b64_json: b64, mime: 'image/png' })
              imagesBytes += b64.length
            }
          }
          return { ok: true, stdout, stderr, ...(images.length > 0 ? { images } : {}) }
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) }
        }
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
