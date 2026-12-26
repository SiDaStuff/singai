import { inWorkspace } from './projectScope'
// AgentTools bridge (desktop): registers the WRITE/EXEC tools into the Sing AI
// `client_tool_request` handler so the model can create/edit files and run
// commands inside the opened project, governed by the agent permission mode
// (Plan = audit only, Ask = approve everything, Auto = edits + verified safe
// commands, Yolo = everything except destructive commands).
//
// Every action goes through the Tauri commands (`write_file`, `edit_file`,
// `run_command`), which enforce the workspace scope, the .env/credential
// refusal policy, and (for commands) the Rust-side safety checker.

import { workspaceApi, type AgentMode, type CommandGate, type CommandSession } from './workspaceBridge'
import { getAgentMode } from './agentMode'
import { commandErrorPreview } from './toolPresentation'
import { beginEditRun, changeSummary, recordCommandRun, type CommandRunRecord } from './editReview'
import { postToolResult, setLocalToolHandler, getLocalToolHandler } from './api'

/** The write/exec tool ids this bridge handles. */
export const AGENT_TOOLS = [
  'create_file',
  'edit_file',
  'delete_file',
  'run_command',
  'start_terminal',
  'ssh_connect',
  'read_command',
  'write_command_input',
  'write_terminal_text',
  'press_terminal_key',
  'stop_command',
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
let currentTerminalOwner: string | null = null
if (typeof window !== 'undefined') {
  window.addEventListener('singai:auth-owner-changed', () => {
    void workspaceApi.closeCommandSessions().catch(() => undefined)
  })
}
let resultListener: ((result: { run_id: string; tool_call_id?: string; tool_id: string; args: Record<string, unknown>; result: Record<string, unknown> }) => void) | null = null
export function setAgentResultListener(fn: typeof resultListener): void { resultListener = fn }
export function beginAgentRun(accountId: string, conversationId: string): string {
  currentRunId = beginEditRun(accountId, conversationId)
  currentTerminalOwner = accountId + ':' + conversationId
  return currentRunId
}
function agentContext() {
  return { currentRunId, currentTerminalOwner, resultListener }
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
    case 'start_terminal': return `Opening terminal: ${String(args['command'] ?? '').slice(0, 50)}`
    case 'ssh_connect': return `Connecting to ${String(args['username'] ?? '')}@${String(args['host'] ?? '')} over SSH`
    case 'read_command': return 'Reading terminal output'
    case 'write_command_input': return 'Typing a command in terminal'
    case 'write_terminal_text': return 'Typing text in terminal'
    case 'press_terminal_key': return `Pressing ${String(args['key'] ?? 'a key')} in terminal`
    case 'stop_command': return 'Stopping terminal session'
    default: return 'Working on project'
  }
}

/** True when the current mode permits writes without approval. */
function editsAutoApproved(): boolean {
  const mode = getAgentMode()
  return mode === 'auto' || mode === 'yolo'
}

function sessionToResult(session: CommandSession): Record<string, unknown> {
  return {
    ok: session.running || session.exit_code === 0 || session.reason === 'Stopped by request',
    interactive: true,
    session_id: session.session_id,
    pid: session.pid,
    running: session.running,
    exit_code: session.exit_code,
    output: session.output
      .replace(/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g, '')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ''),
    cursor: session.cursor,
    output_truncated: session.output_truncated,
    timed_out: session.timed_out,
    reason: session.reason,
    risk: session.risk,
    required_approval: session.required_approval,
  }
}

async function runApprovedTerminalAction(
  title: string,
  run: (approved: boolean) => Promise<CommandGate>,
): Promise<Record<string, unknown>> {
  let gate = await run(false)
  if (gate.kind === 'needsApproval') {
    const approved = await requestApproval('command', title, 'risk: ' + gate.risk)
    if (!approved) return { ok: false, error: 'the user declined terminal input', command: title, risk: gate.risk }
    gate = await run(true)
  }
  return gateToResult(gate)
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
    return sessionToResult(gate)
  }
  return {
    ok: gate.ok,
    exit_code: gate.exit_code,
    stdout: gate.stdout,
    stderr: gate.stderr,
    risk: gate.risk,
  }
}

/** Keep the captured log in the local review and activity. Only send a concise
 * excerpt to the model so a verbose build cannot exhaust the delivery limit. */
export function commandResultForModel(result: Record<string, unknown>): Record<string, unknown> {
  const limit = 8192
  const brief = { ...result }
  for (const key of ['stdout', 'stderr']) {
    const log = result[key]
    if (typeof log !== 'string' || log.length <= limit) continue
    const head = log.slice(0, limit / 2).replace(/[\uD800-\uDBFF]$/, '')
    const tail = log.slice(-limit / 2).replace(/^[\uDC00-\uDFFF]/, '')
    const diagnostic = result.ok === false ? commandErrorPreview(log) : ''
    const extra = diagnostic && !head.includes(diagnostic) && !tail.includes(diagnostic) ? diagnostic + '\n' : ''
    brief[key] = head + '\n… [' + (log.length - head.length - tail.length) + ' characters omitted] …\n' + extra + tail
    brief.truncated = true
  }
  return brief
}

/** Execute one agent tool through the Tauri backend. */
async function runAgentTool(
  toolId: AgentToolId,
  args: Record<string, unknown>,
  { currentRunId, currentTerminalOwner }: ReturnType<typeof agentContext>,
): Promise<Record<string, unknown>> {
  const mode: AgentMode = getAgentMode()
  const label = toolLabel(toolId, args)
  const required: Record<AgentToolId, string[]> = {
    create_file: ['path', 'content'], edit_file: ['path', 'search', 'replace'], delete_file: ['path'],
    run_command: ['command'], start_terminal: ['command'], ssh_connect: ['host', 'username'], read_command: ['session_id'],
    write_command_input: ['session_id', 'input'], write_terminal_text: ['session_id', 'text'],
    press_terminal_key: ['session_id', 'key'], stop_command: ['session_id'], make_dir: ['path'],
  }
  const invalid = required[toolId].filter((key) => typeof args[key] !== 'string' || !(args[key] as string).trim())
  if (invalid.length) return { ok: false, error: `Invalid ${toolId} arguments: ${invalid.join(', ')} must be supplied as strings. Retry with the complete declared JSON arguments; no action was taken.` }
  if (getAgentMode() === 'plan') return { ok: false, error: 'Plan mode is read-only; no action was taken.' }
  if (toolId !== 'run_command' && toolId !== 'make_dir' && !currentRunId) return { ok: false, error: 'No active edit-review run; no file was changed.' }
  if (toolId !== 'run_command' && toolId !== 'make_dir' && !currentTerminalOwner) return { ok: false, error: 'No active terminal owner; no command was run.' }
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
        const interactive = args['interactive'] === true
        if (interactive && !currentTerminalOwner) return { ok: false, error: 'No active conversation is available to own this terminal session.' }
        if (interactive && background) return { ok: false, error: 'Interactive terminals cannot run in the background.' }
        const session = interactive ? { owner: currentTerminalOwner!, interactive: true, waitMs: 1000 } : undefined
        const startedAt = Date.now()
        const recordRun = (record: Omit<CommandRunRecord, 'id' | 'command' | 'startedAt' | 'endedAt'>) => recordCommandRun({
          id: `${currentRunId ?? ''}:${startedAt}`,
          command,
          startedAt,
          endedAt: Date.now(),
          ...record,
        })
        const workingDir = String(args.working_dir ?? '').trim() || undefined
        const run = (approved: boolean) => workspaceApi.runCommand(mode, command, approved, timeoutSecs, background, session, workingDir)
        let gate = await run(false)
        if (gate.kind === 'needsApproval') {
          const approved = await requestApproval(
            'command',
            gate.command,
            [workingDir && 'Directory: ' + workingDir, 'Risk: ' + gate.risk].filter(Boolean).join(' · '),
          )
          if (!approved) {
            const declined = { ok: false, error: 'the user declined this command', risk: gate.risk, command }
            recordRun({ ok: false, outcome: 'declined', risk: gate.risk, error: declined.error })
            return declined
          }
          gate = await run(true)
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
        // The call already carries the command. Keep the model response focused
        // on the outcome and diagnostics. The edit-review log retains the command.
        return commandResult
      }
      case 'start_terminal': {
        const command = String(args['command'] ?? '').trim()
        if (!command) return { ok: false, error: 'missing terminal command' }
        if (!currentTerminalOwner) return { ok: false, error: 'No active conversation is available to own this terminal session.' }
        const timeoutSecs = typeof args['timeout_secs'] === 'number' ? Math.min(3600, Math.max(1, args['timeout_secs'] as number)) : 1800
        const session = { owner: currentTerminalOwner, interactive: true, waitMs: 1000 }
        const title = 'Start interactive terminal: ' + command.slice(0, 100)
        const result = await runApprovedTerminalAction(title, (approved) =>
          workspaceApi.runCommand(mode, command, approved, timeoutSecs, false, session))
        return { ...result, command, interactive: true, change_tracking: 'Terminal and remote changes are outside the local edit-review panel.' }
      }
      case 'ssh_connect': {
        const host = String(args['host'] ?? '').trim()
        const username = String(args['username'] ?? '').trim()
        const port = typeof args['port'] === 'number' ? args['port'] as number : 22
        if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host) || host.includes('..')) {
          return { ok: false, error: 'Use a DNS host name or IPv4 address only; SSH options and shell syntax are not accepted.' }
        }
        if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(username)) return { ok: false, error: 'The SSH username may contain only letters, numbers, underscores, dots, and hyphens, and must start with a letter or underscore.' }
        if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'SSH port must be an integer from 1 to 65535.' }
        if (!currentTerminalOwner) return { ok: false, error: 'No active conversation is available to own this terminal session.' }
        const command = 'ssh -tt -o StrictHostKeyChecking=yes -p ' + port + ' ' + username + '@' + host
        const timeoutSecs = typeof args['timeout_secs'] === 'number' ? Math.min(3600, Math.max(1, args['timeout_secs'] as number)) : 1800
        const title = 'Connect to ' + username + '@' + host + ' over SSH'
        const session = { owner: currentTerminalOwner, interactive: true, waitMs: 1500 }
        let gate = await workspaceApi.runCommand(mode, command, false, timeoutSecs, false, session)
        if (gate.kind === 'needsApproval') {
          const approved = await requestApproval('command', title, 'SSH opens a network connection and an interactive remote shell. Terminal actions require separate approval.')
          if (!approved) return { ok: false, error: 'the user declined the SSH connection', host, username }
          gate = await workspaceApi.runCommand(mode, command, true, timeoutSecs, false, session)
        }
        return { ...gateToResult(gate), command, ssh_host: host, ssh_username: username, credentials: 'Uses configured OpenSSH keys/agent; never send passwords or private keys through chat.', change_tracking: 'Remote file changes are outside the local edit-review panel.' }
      }
      case 'read_command': {
        const sessionId = String(args['session_id'])
        const cursor = typeof args['cursor'] === 'number' ? args['cursor'] as number : 0
        const waitMs = typeof args['wait_ms'] === 'number' ? args['wait_ms'] as number : 1000
        return sessionToResult(await workspaceApi.readCommand(currentTerminalOwner!, sessionId, cursor, waitMs))
      }
      case 'write_command_input': {
        const sessionId = String(args['session_id'])
        const input = String(args['input'])
        const cursor = typeof args['cursor'] === 'number' ? args['cursor'] as number : 0
        const waitMs = typeof args['wait_ms'] === 'number' ? args['wait_ms'] as number : 1000
        return runApprovedTerminalAction('Submit terminal line: ' + input.slice(0, 100), (approved) =>
          workspaceApi.writeCommandInput(mode, currentTerminalOwner!, sessionId, input, approved, cursor, waitMs))
      }
      case 'write_terminal_text': {
        const sessionId = String(args['session_id'])
        const text = String(args['text'])
        const cursor = typeof args['cursor'] === 'number' ? args['cursor'] as number : 0
        const waitMs = typeof args['wait_ms'] === 'number' ? args['wait_ms'] as number : 1000
        return runApprovedTerminalAction('Type ' + text.length + ' characters in terminal', (approved) =>
          workspaceApi.writeTerminalText(mode, currentTerminalOwner!, sessionId, text, approved, cursor, waitMs))
      }
      case 'press_terminal_key': {
        const sessionId = String(args['session_id'])
        const key = String(args['key']).toLowerCase()
        const allowedKeys = ['enter', 'tab', 'escape', 'backspace', 'ctrl-c', 'ctrl-d', 'ctrl-o', 'ctrl-x', 'up', 'down', 'left', 'right']
        if (!allowedKeys.includes(key)) return { ok: false, error: 'Unsupported terminal key. Use one of the documented key names.' }
        const cursor = typeof args['cursor'] === 'number' ? args['cursor'] as number : 0
        const waitMs = typeof args['wait_ms'] === 'number' ? args['wait_ms'] as number : 1000
        return runApprovedTerminalAction('Press terminal key ' + key, (approved) =>
          workspaceApi.pressTerminalKey(mode, currentTerminalOwner!, sessionId, key, approved, cursor, waitMs))
      }
      case 'stop_command': {
        const sessionId = String(args['session_id'])
        const cursor = typeof args['cursor'] === 'number' ? args['cursor'] as number : 0
        return sessionToResult(await workspaceApi.stopCommand(currentTerminalOwner!, sessionId, cursor))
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
  owner = agentContext(),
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
  const result = await runAgentTool(req.tool_id, normalized, owner)
  try {
    owner.resultListener?.({ run_id: owner.currentRunId ?? '', tool_call_id: req.tool_call_id, tool_id: req.tool_id, args: normalized, result })
  } catch { /* An unavailable view must not break result delivery. */ }
  return result
}

/** Enable the agent bridge: agent-tool requests arriving over the existing
 *  `client_tool_request` SSE event execute through Tauri. Project tools and
 *  local-data tools fall through to their handlers. */
export function enableAgentToolBridge(onActivity?: (activity: string) => void, path?: string, current = () => true): void {
  const owner = agentContext()
  const mode = getAgentMode()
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
      const result: Record<string, unknown> | null = await inWorkspace(path,
        () => current() && mode === getAgentMode(), () => handleAgentToolRequest(req, owner))
        .catch(error => ({ ok: false, error: String(error) }))
      await postToolResult(req.request_id, req.tool_id === 'run_command' && result ? commandResultForModel(result) : result)
      return
    }
    return previous?.(req)
  })
}

/** Disable the agent bridge (clears the activity listeners). */
export function disableAgentToolBridge(): void {
  setAgentActivityListener(null)
}
