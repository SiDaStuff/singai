import { selectWorkspace } from './projectScope'
// Workspace extension bridge: typed wrappers around the Tauri commands that
// power the coding-environment extensions (project folder + file explorer).
// All filesystem access is scoped server-side to the selected workspace root;
// .env files and credentials are refused upstream and never reach this layer.

export interface TreeNode {
  name: string
  rel: string
  is_dir: boolean
  children: TreeNode[] | null
}

export interface FileContent {
  rel: string
  content: string
  name: string
}

export interface WorkspaceInfo {
  name: string
  path: string
}

export interface DroppedFile {
  name: string
  size: number
  data_base64: string
}

/** The agent permission mode (Codex-style): Plan is audit-only, Ask approves
 *  every action, Auto runs safe commands + file edits and verifies commands
 *  through the safety checker, Yolo skips command checks and approvals. */
export type AgentMode = 'plan' | 'ask' | 'auto' | 'yolo'

export interface CommandResult {
  ok: boolean
  exit_code: number | null
  stdout: string
  stderr: string
  risk: string
  required_approval: boolean
}

/** Local, account/conversation/project-scoped PTY session. Output is combined. */
export interface CommandSession {
  session_id: string
  pid: number | null
  running: boolean
  exit_code: number | null
  output: string
  cursor: number
  output_truncated: boolean
  timed_out: boolean
  reason: string | null
  risk: string
  required_approval: boolean
}
export interface InteractiveCommandOptions { owner: string; interactive: boolean; waitMs?: number }

/** Discriminated union returned by the Rust command gate. */
export type CommandGate =
  | { kind: 'ran'; ok: boolean; exit_code: number | null; stdout: string; stderr: string; risk: string; required_approval: boolean }
  | { kind: 'background'; pid: number; started: string }
  | ({ kind: 'session' } & CommandSession)
  | { kind: 'needsApproval'; risk: string; command: string }
  | { kind: 'refused'; reason: string }

export interface FileChange {
  id: string
  run_id: string
  path: string
  status: 'pending' | 'kept' | 'reverted'
  start_line: number
  removed: number
  added: number
  before: string
  after: string
  preview_truncated: boolean
}
export interface WriteResult { ok: boolean; path: string; bytes: number; change?: FileChange }

export const workspaceApi = {
  async openFolder(): Promise<WorkspaceInfo | null> {
    const { invoke } = await import('@tauri-apps/api/core')
    return selectWorkspace(() => invoke<WorkspaceInfo | null>('open_folder'))
  },
  async setWorkspace(path: string): Promise<WorkspaceInfo> {
    // Queue the selection before any explorer effect can enqueue a tree read.
    return selectWorkspace(async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      return invoke<WorkspaceInfo>('set_workspace', { path })
    })
  },
  async getWorkspace(): Promise<WorkspaceInfo | null> {
    const { invoke } = await import('@tauri-apps/api/core')
    return selectWorkspace(() => invoke<WorkspaceInfo | null>('get_workspace'))
  },
  /** Read one regular file delivered by Tauri's native user drag/drop event. */
  async readDroppedFile(path: string): Promise<DroppedFile> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<DroppedFile>('read_dropped_file', { path })
  },
  async listTree(): Promise<TreeNode[]> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<TreeNode[]>('list_tree')
  },
  async readFile(rel: string): Promise<FileContent> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<FileContent>('read_file', { rel })
  },
  /** Create or overwrite a text file inside the workspace. */
  async writeFile(rel: string, content: string, createOnly = false, reviewRun?: string): Promise<WriteResult> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('write_file', { rel, content, createOnly, reviewRun })
  },
  /** Codex-style search/replace edit: `search` must occur exactly once. */
  async editFile(rel: string, search: string, replace: string, reviewRun?: string): Promise<WriteResult> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('edit_file', { rel, search, replace, reviewRun })
  },
  /** Delete a file or empty directory inside the workspace. */
  async deletePath(rel: string, reviewRun?: string): Promise<WriteResult> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('delete_path', { rel, reviewRun })
  },
  /** Create a directory inside the workspace. */
  async makeDir(rel: string): Promise<{ ok: boolean; path: string }> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('make_dir', { rel })
  },
  async listChanges(scopePrefix: string): Promise<FileChange[]> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('list_edit_changes', { scopePrefix })
  },
  async reviewEdits(runId: string, action: 'keep' | 'revert', ids?: string[]): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('review_edits', { runId, action, ids })
  },
  /** Run a shell command (PowerShell on Windows, bash elsewhere). `background`
 *  detaches it (dev server / watcher) and returns a `Background` gate. */
  async runCommand(
    mode: AgentMode,
    command: string,
    approved = false,
    timeoutSecs?: number,
    background = false,
    session?: InteractiveCommandOptions,
    workingDir?: string,
  ): Promise<CommandGate> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<CommandGate>('run_command', {
      mode,
      command,
      approved,
      timeoutSecs,
      background,
      workingDir,
      ...(session ? { interactive: session.interactive, owner: session.owner, waitMs: session.waitMs } : {}),
    })
  },
  async readCommand(owner: string, sessionId: string, cursor = 0, waitMs = 1000): Promise<CommandSession> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('read_command', { owner, sessionId, cursor, waitMs })
  },
  async writeCommandInput(mode: AgentMode, owner: string, sessionId: string, input: string, approved = false, cursor = 0, waitMs = 1000): Promise<CommandGate> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('write_command_input', { mode, owner, sessionId, input, approved, cursor, waitMs })
  },
  async writeTerminalText(mode: AgentMode, owner: string, sessionId: string, text: string, approved = false, cursor = 0, waitMs = 1000): Promise<CommandGate> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('write_terminal_text', { mode, owner, sessionId, text, approved, cursor, waitMs })
  },
  async pressTerminalKey(mode: AgentMode, owner: string, sessionId: string, key: string, approved = false, cursor = 0, waitMs = 1000): Promise<CommandGate> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('press_terminal_key', { mode, owner, sessionId, key, approved, cursor, waitMs })
  },
  async stopCommand(owner: string, sessionId: string, cursor = 0): Promise<CommandSession> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('stop_command', { owner, sessionId, cursor })
  },
  async closeCommandSessions(): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('close_command_sessions')
  },
  /** Classify a command without running it. */
  async checkCommand(mode: AgentMode, command: string): Promise<CommandGate> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<CommandGate>('check_command', { mode, command })
  },
  // ---------- Model Context Protocol (MCP) ----------
  async getMcpConfig(): Promise<McpConfigItem[]> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('get_mcp_config')
  },
  async getMcpStatus(): Promise<McpSnapshot> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('get_mcp_status')
  },
  async refreshMcpServers(): Promise<McpSnapshot> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('refresh_mcp_servers')
  },
  /** Save local configuration and reconnect the configured servers. */
  async setMcpConfig(configs: McpConfigItem[]): Promise<McpSnapshot> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('set_mcp_config', { configs })
  },
  async mcpRequest(server: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('mcp_request', { server, method, params })
  },
  /** List tools discovered across connected MCP servers. */
  async listMcpTools(): Promise<McpToolInfo[]> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('list_mcp_tools')
  },
  /** Call a tool on a connected MCP server (`serverTool` is `server::tool`). */
  async callMcpTool(serverTool: string, args: Record<string, unknown>): Promise<unknown> {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke('call_mcp_tool', { serverTool, args })
  },
}

export interface McpConfigItem {
  name: string
  transport?: 'stdio' | 'http'
  command?: string[]
  env?: Record<string, string>
  cwd?: string | null
  url?: string | null
  headers?: Record<string, string>
  enabled?: boolean
  timeout_secs?: number
}
export interface McpToolInfo {
  server: string
  name: string
  description?: string | null
  input_schema: unknown
}
export interface McpSnapshot {
  servers: { name: string; status: 'connected' | 'disabled' | 'disconnected' | 'error'; error?: string | null; tools: number; capabilities: Record<string, unknown>; server_info: unknown }[]
  tools: McpToolInfo[]
  errors: string[]
}

/** True when running on Android (Tauri mobile). The project-folder / agent
 *  file-editing features are desktop-only and must be hidden here. */
export function isAndroid(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = (navigator.userAgent || '').toLowerCase()
  const p = (navigator.platform || '').toLowerCase()
  return ua.includes('android') || p.includes('android')
}

/** True when running inside the Tauri DESKTOP shell (vs the web app or Android).
 *  Android is a Tauri shell too, but it does NOT have the native project-folder
 *  / filesystem features, so it is excluded here. */
export function isDesktop(): boolean {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return false
  return !isAndroid()
}
