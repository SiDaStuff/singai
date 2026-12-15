// AgentTools bridge (desktop): registers the WRITE/EXEC tools into the Sing AI
// `client_tool_request` handler so the model can create/edit files and run
// commands inside the opened project, governed by the agent permission mode
// (Plan = audit only, Ask = approve everything, Auto = edits + verified safe
// commands, Yolo = everything except destructive commands).
//
// Every action goes through the Tauri commands (`write_file`, `edit_file`,
// `run_command`), which enforce the workspace scope, the .env/credential
// refusal policy, and (for commands) the Rust-side safety checker.

import { workspaceApi, type AgentMode, type CommandGate } from './workspaceBridge'
import { getAgentMode } from './agentMode'
import { beginEditRun, changeSummary, recordCommandRun, type CommandRunRecord } from './editReview'
import { postToolResult, setLocalToolHandler, getLocalToolHandler } from './api'

/** The write/exec tool ids this bridge handles. */
export const AGENT_TOOLS = [
  'create_file',
  'edit_file',
  'delete_file',
  'run_command',
  'make_dir',
] as const

export type AgentToolId = (typeof AGENT_TOOLS)[number]

export function isAgentTool(toolId: string): toolId is AgentToolId {
  return (AGENT_TOOLS as readonly string[]).includes(toolId)
}

/** Activity/settle listeners so the chat shows "Writing src/main.rs" rows. */
let activityListener: ((activity: string) => void) | null = null
let settleListener: ((label: string) => void) | null = null
let currentRunId: string | null = null
let resultListener: ((result: { run_id: string; tool_call_id?: string; tool_id: string; args: Record<string, unknown>; result: Record<string, unknown> }) => void) | null = null
export function setAgentResultListener(fn: typeof resultListener): void { resultListener = fn }
export function beginAgentRun(accountId: string, conversationId: string): string {
  currentRunId = beginEditRun(accountId, conversationId)
  return currentRunId
}
function emitResult(toolId: string, args: Record<string, unknown>, result: Record<string, unknown>, toolCallId?: string): void {
  try { resultListener?.({ run_id: currentRunId ?? '', tool_call_id: toolCallId, tool_id: toolId, args, result }) } catch { /* UI must not break tool result */ }
}
/** Approval prompt: the UI renders a card and resolves with the user's choice. */
export type ApprovalResolver = (request: {
  kind: 'edit' | 'command' | 'mcp'
  title: string
  detail?: string
}) => Promise<boolean>
let approvalResolver: ApprovalResolver | null = null

export function setAgentActivityListener(fn: ((activity: string) => void) | null): void {
  activityListener = fn
}
export function setAgentSettleListener(fn: ((label: string) => void) | null): void {
  settleListener = fn
}
/** Install the approval UI hook (a modal that resolves true/false). */
export function setApprovalResolver(fn: ApprovalResolver | null): void {
  approvalResolver = fn
}

function notify(activity: string): void {
  try {
    activityListener?.(activity)
  } catch {
    /* listener errors never break tool execution */
  }
}
function settle(label: string): void {
  try {
    settleListener?.(label)
  } catch {
    /* settle is best-effort */
  }
}

/** Ask the user for approval (Ask mode / elevated commands). Resolves false
 *  when no approval UI is installed (fail-closed). */
async function requestApproval(kind: 'edit' | 'command' | 'mcp', title: string, detail?: string): Promise<boolean> {
  if (!approvalResolver) return false
  return approvalResolver({ kind, title, detail })
}

export async function requestExternalApproval(title: string, detail?: string): Promise<boolean> {
  return requestApproval('mcp', title, detail)
}

/** Human label for one agent tool call. */
function toolLabel(toolId: string, args: Record<string, unknown>): string {
  switch (toolId) {
    case 'create_file': return `Creating ${String(args['path'] ?? 'file')}`
    case 'edit_file': return `Editing ${String(args['path'] ?? 'file')}`
    case 'delete_file': return `Deleting ${String(args['path'] ?? 'path')}`
    case 'make_dir': return `Creating folder ${String(args['path'] ?? '')}`
    case 'run_command': return `Running: ${String(args['command'] ?? '').slice(0, 60)}`
    default: return 'Working on project'
  }
}

/** True when the current mode permits writes without approval. */
function editsAutoApproved(): boolean {
  const mode = getAgentMode()
  return mode === 'auto' || mode === 'yolo'
}

/** Render one CommandGate into the tool-result shape the model sees. */
function gateToResult(gate: CommandGate): Record<string, unknown> {
  if (gate.kind === 'refused') {
    return { ok: false, error: gate.reason }
  }
  if (gate.kind === 'background') {
    return {
      ok: true,
      background: true,
      pid: gate.pid,
      note: 'Command started detached in the background (PID ' + gate.pid + '). Continue other work; verify the effect (e.g. a port responding) rather than expecting a stdout return.',
    }
  }
  if (gate.kind === 'needsApproval') {
    return { ok: false, needs_approval: true, risk: gate.risk, command: gate.command, error: 'the command requires user approval and was not run' }
  }
  if (gate.kind === 'session') {
    return {
      ok: gate.running || gate.exit_code === 0,
      interactive: true,
      session_id: gate.session_id,
      pid: gate.pid,
      running: gate.running,
      exit_code: gate.exit_code,
      output: gate.output,
      cursor: gate.cursor,
      output_truncated: gate.output_truncated,
      timed_out: gate.timed_out,
      risk: gate.risk,
      required_approval: gate.required_approval,
    }
  }
  return {
    ok: gate.ok,
    exit_code: gate.exit_code,
    stdout: gate.stdout,
    stderr: gate.stderr,
    risk: gate.risk,
  }
}

/** Execute one agent tool through the Tauri backend. */
async function runAgentTool(
  toolId: AgentToolId,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const mode: AgentMode = getAgentMode()
  const label = toolLabel(toolId, args)
  const required = toolId === 'create_file' ? ['path', 'content'] : toolId === 'edit_file' ? ['path', 'search', 'replace'] : toolId === 'delete_file' ? ['path'] : toolId === 'make_dir' ? ['path'] : ['command']
  const invalid = required.filter((key) => typeof args[key] !== 'string' || (key !== 'content' && key !== 'replace' && !(args[key] as string).trim()))
  if (invalid.length) return { ok: false, error: `Invalid ${toolId} arguments: ${invalid.join(', ')} must be supplied as strings. Retry with the complete declared JSON arguments; no action was taken.` }
  if (getAgentMode() === 'plan') return { ok: false, error: 'Plan mode is read-only; no action was taken.' }
  if (toolId !== 'run_command' && toolId !== 'make_dir' && !currentRunId) return { ok: false, error: 'No active edit-review run; no file was changed.' }
  const reviewRun = currentRunId!
  notify(label)
  try {
    switch (toolId) {
      case 'create_file': {
        const path = String(args['path'] ?? '')
        const content = String(args['content'] ?? '')
        if (!path) return { ok: false, error: 'missing "path"' }
        if (!editsAutoApproved()) {
          const approved = await requestApproval('edit', `Create ${path}`, `${content.length} chars`)
          if (!approved) return { ok: false, error: 'the user declined this file creation' }
        }
        // createOnly=false: a model that re-creates an existing file (e.g.
        // re-running a setup step) must not dead-end on "already exists" — the
        // call is idempotent (full overwrite), and the overwrite is still tracked
        // in the review run. `create_file` semantics stay "ensure file exists
        // with exactly this content", matching what models actually intend.
        const r = await workspaceApi.writeFile(path, content, false, reviewRun)
        return { ok: r.ok, path: r.path, bytes: r.bytes, ...changeSummary(r.change) }
      }
      case 'edit_file': {
        const path = String(args['path'] ?? '')
        const search = String(args['search'] ?? '')
        const replace = String(args['replace'] ?? '')
        if (!path) return { ok: false, error: 'missing "path"' }
        if (!editsAutoApproved()) {
          const approved = await requestApproval('edit', `Edit ${path}`, search.slice(0, 120))
          if (!approved) return { ok: false, error: 'the user declined this edit' }
        }
        const r = await workspaceApi.editFile(path, search, replace, reviewRun)
        return { ok: r.ok, path: r.path, bytes: r.bytes, ...changeSummary(r.change) }
      }
      case 'delete_file': {
        const path = String(args['path'] ?? '')
        if (!path) return { ok: false, error: 'missing "path"' }
        // Deletion asks the user in Ask mode (and always in Plan, handled above).
        // In Auto/YOLO the deletion runs unattended — it is still tracked in the
        // edit-review run, so it stays revertible from the review panel.
        if (!editsAutoApproved()) {
          const approved = await requestApproval('edit', `Delete ${path}`)
          if (!approved) return { ok: false, error: 'the user declined this deletion' }
        }
        const r = await workspaceApi.deletePath(path, reviewRun)
        return { ok: r.ok, path: r.path, ...changeSummary(r.change) }
      }
      case 'make_dir': {
        const path = String(args['path'] ?? '')
        if (!path) return { ok: false, error: 'missing "path"' }
        if (!editsAutoApproved()) {
          const approved = await requestApproval('edit', `Create folder ${path}`)
          if (!approved) return { ok: false, error: 'the user declined this folder creation' }
        }
        const r = await workspaceApi.makeDir(path)
        return { ok: r.ok, path: r.path }
      }
      case 'run_command': {
        const command = String(args['command'] ?? '')
        const shell = String(args['shell'] ?? 'auto')
        if (!command) return { ok: false, error: 'missing "command"' }
        void shell // Rust picks PowerShell (Windows) / bash (elsewhere)
        // Optional per-command timeout the model may set (seconds) so a long
        // build isn't killed early but a hung command can't run forever.
        const timeoutSecs = typeof args['timeout_secs'] === 'number' ? args['timeout_secs'] as number : undefined
        const background = args['background'] === true
        const startedAt = Date.now()
        const recordRun = (record: Omit<CommandRunRecord, 'id' | 'command' | 'startedAt' | 'endedAt'>) => recordCommandRun({
          id: `${currentRunId ?? ''}:${startedAt}`,
          command,
          startedAt,
          endedAt: Date.now(),
          ...record,
        })
        let gate = await workspaceApi.runCommand(mode, command, false, timeoutSecs, background)
        if (gate.kind === 'needsApproval') {
          const approved = await requestApproval(
            'command',
            gate.command,
            `risk: ${gate.risk}`,
          )
          if (!approved) {
            const declined = { ok: false, error: 'the user declined this command', risk: gate.risk, command }
            recordRun({ ok: false, outcome: 'declined', risk: gate.risk, error: declined.error })
            return declined
          }
          gate = await workspaceApi.runCommand(mode, command, true, timeoutSecs, background)
        }
        const commandResult = gateToResult(gate)
        const outcome = gate.kind === 'ran'
          ? (gate.ok ? 'completed' : 'failed')
          : gate.kind === 'background' ? 'background'
            : gate.kind === 'needsApproval' ? 'needsApproval' : 'refused'
        recordRun({
          ok: commandResult.ok === true,
          outcome,
          exit_code: typeof commandResult.exit_code === 'number' ? commandResult.exit_code : null,
          risk: typeof commandResult.risk === 'string' ? commandResult.risk : undefined,
          error: typeof commandResult.error === 'string' ? commandResult.error : undefined,
          stdout: typeof commandResult.stdout === 'string' ? commandResult.stdout : undefined,
          stderr: typeof commandResult.stderr === 'string' ? commandResult.stderr : undefined,
          background_pid: typeof commandResult.pid === 'number' ? commandResult.pid : undefined,
        })
        return { ...commandResult, command, mutating: true, change_tracking: 'shell-created file changes are not tracked or revertible in this review panel; inspect the project diff before keeping changes' }
      }
      default:
        return { ok: false, error: `unknown agent tool "${toolId}"` }
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    if (toolId === 'run_command') recordCommandRun({
      id: `${currentRunId ?? ''}:${crypto.randomUUID()}`,
      command: String(args.command ?? ''), startedAt: Date.now(), endedAt: Date.now(),
      ok: false, outcome: 'execution-error', error,
    })
    return { ok: false, error }
  } finally {
    settle(label)
  }
}

/** Handle a `client_tool_request` for an agent tool. Returns null when the
 *  tool id belongs to another handler (project/local-data tools). */
export async function handleAgentToolRequest(
  req: { request_id: string; tool_call_id?: string; tool_id: string; args: Record<string, unknown> },
): Promise<Record<string, unknown> | null> {
  if (!isAgentTool(req.tool_id)) return null
  // The backend validates first; normalize ONLY explicit transport wrappers,
  // never infer a path or replacement from prose or previous calls.
  let args: unknown = req.args
  for (let i = 0; i < 3; i++) {
    if (typeof args === 'string') {
      try { args = JSON.parse(args); continue } catch { break }
    }
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      const object = args as Record<string, unknown>
      const keys = Object.keys(object)
      if (keys.length === 1 && ['args', 'arguments', 'parameters', 'input'].includes(keys[0])) { args = object[keys[0]]; continue }
    }
    break
  }
  const normalized: Record<string, unknown> =
    args && typeof args === 'object' && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {}
  // Normalize common parameter aliases on the client bridge too.
  if (!normalized['path']) {
    for (const k of ['file_path', 'filepath', 'file', 'filename', 'rel', 'target_file']) {
      if (typeof normalized[k] === 'string' && (normalized[k] as string).trim()) {
        normalized['path'] = normalized[k]
        break
      }
    }
  }
  if (!normalized['command']) {
    for (const k of ['cmd', 'script', 'bash', 'powershell', 'shell_command']) {
      if (typeof normalized[k] === 'string' && (normalized[k] as string).trim()) {
        normalized['command'] = normalized[k]
        break
      }
    }
  }
  if (!normalized['search']) {
    for (const k of ['old_str', 'old_string', 'old_text', 'find', 'target']) {
      if (typeof normalized[k] === 'string') {
        normalized['search'] = normalized[k]
        break
      }
    }
  }
  if (normalized['replace'] === undefined) {
    for (const k of ['new_str', 'new_string', 'new_text', 'replacement']) {
      if (typeof normalized[k] === 'string') {
        normalized['replace'] = normalized[k]
        break
      }
    }
  }
  if (normalized['content'] === undefined) {
    for (const k of ['text', 'body', 'code', 'file_text']) {
      if (typeof normalized[k] === 'string') {
        normalized['content'] = normalized[k]
        break
      }
    }
  }
  const result = await runAgentTool(req.tool_id, normalized)
  emitResult(req.tool_id, normalized, result, req.tool_call_id)
  return result
}

/** Enable the agent bridge: agent-tool requests arriving over the existing
 *  `client_tool_request` SSE event execute through Tauri. Project tools and
 *  local-data tools fall through to their handlers. */
export function enableAgentToolBridge(onActivity?: (activity: string) => void): void {
  setAgentActivityListener((activity) => {
    try {
      onActivity?.(activity)
    } catch {
      /* activity UI errors never break tool execution */
    }
  })
  const previous = getLocalToolHandler()
  setLocalToolHandler(async (req) => {
    if (isAgentTool(req.tool_id)) {
      const result = await handleAgentToolRequest(req)
      await postToolResult(req.request_id, result)
      return
    }
    return previous?.(req)
  })
}

/** Disable the agent bridge (clears the activity listeners). */
export function disableAgentToolBridge(): void {
  setAgentActivityListener(null)
}
