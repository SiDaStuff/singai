// Project intelligence bridge (Stage 2).
//
// When a project folder is open, this module:
//   1. registers the read-only project tools into the existing Sing AI
//      `client_tool_request` handler (so the model's tool calls execute against
//      the Tauri backend and the results flow back through the normal loop),
//   2. exposes the project-aware context lines (name, root, project info) that
//      the chat page prepends to the turn context,
//   3. tracks the current project in memory.
//
// The tools are executed by the Rust backend (`run_project_tool`); the frontend
// bridge only validates the tool id and forwards the arguments. All filesystem
// access stays scoped server-side to the opened project root.

import type { WorkspaceInfo } from './workspaceBridge'
import { postToolResult, setLocalToolHandler, getLocalToolHandler } from './api'

/** The read-only project tool ids the backend implements. Anything else is
 *  rejected here before reaching Tauri. */
export const PROJECT_TOOLS = [
  'list_project_files',
  'read_project_file',
  'search_project_files',
  'get_project_structure',
  'get_project_info',
] as const

export type ProjectToolId = (typeof PROJECT_TOOLS)[number]

export function isProjectTool(toolId: string): toolId is ProjectToolId {
  return (PROJECT_TOOLS as readonly string[]).includes(toolId)
}

/** The current project (null when no folder is open). */
let currentProject: WorkspaceInfo | null = null
/** Cached project info for the context header (refreshed on open). */
let cachedInfo: Record<string, unknown> | null = null
/** Activity listener: the chat page shows project investigation activity. */
let activityListener: ((activity: string) => void) | null = null
/** Settle listener: closes the activity row once the tool finished. */
let settleListener: ((activity: string) => void) | null = null
let resultListener: ((toolId: string, args: Record<string, unknown>, result: { ok: boolean; result?: unknown; error?: string }, toolCallId?: string) => void) | null = null
export function setProjectResultListener(fn: typeof resultListener): void { resultListener = fn }

export function setProjectActivityListener(fn: ((activity: string) => void) | null): void {
  activityListener = fn
}

export function setProjectSettleListener(fn: ((activity: string) => void) | null): void {
  settleListener = fn
}

function notifyActivity(activity: string): void {
  try {
    activityListener?.(activity)
  } catch {
    /* listener errors never break tool execution */
  }
}

/** The currently open project, if any. */
export function currentWorkspace(): WorkspaceInfo | null {
  return currentProject
}

/** Set/clear the open project. Refreshes the cached project info in the background. */
export async function setProject(ws: WorkspaceInfo | null): Promise<void> {
  currentProject = ws
  cachedInfo = null
  if (ws) {
    void (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const env = await invoke<{ ok: boolean; result?: unknown; error?: string }>('run_project_tool', {
          name: 'get_project_info',
          args: {},
        })
        if (currentProject?.path === ws.path && env.ok && env.result) {
          cachedInfo = env.result as Record<string, unknown>
        }
      } catch {
        /* info is best-effort; the tools still work */
      }
    })()
  }
}

/** Human label for one project tool call (shown as activity in the chat). */
export function toolActivityLabel(toolId: string, args: Record<string, unknown>): string {
  switch (toolId) {
    case 'list_project_files':
      return `Listing ${String(args['dir'] ?? 'project root') || 'project root'}`
    case 'read_project_file':
      return `Reading ${String(args['path'] ?? 'file')}`
    case 'search_project_files':
      return `Searching files for "${String(args['pattern'] ?? '').slice(0, 40)}"`
    case 'get_project_structure':
      return 'Exploring project structure'
    case 'get_project_info':
      return 'Inspecting dependencies and entry points'
    default:
      return 'Inspecting project'
  }
}

/** Execute one project tool through the Tauri backend. Bounded, scoped, and
 *  read-only server-side; the envelope mirrors the Rust `ToolEnvelope`. */
export async function runProjectTool(
  toolId: ProjectToolId,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const { invoke } = await import('@tauri-apps/api/core')
  const label = toolActivityLabel(toolId, args)
  notifyActivity(label)
  try {
    const env = await invoke<{ ok: boolean; result?: unknown; error?: string }>('run_project_tool', {
      name: toolId,
      args,
    })
    // Close the activity row once the tool finished (success or readable error).
    try {
      settleListener?.(label)
    } catch {
      /* settle is best-effort */
    }
    return env
  } catch (e) {
    try {
      settleListener?.(label)
    } catch {
      /* settle is best-effort */
    }
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Handle a backend `client_tool_request` for a project tool. Returns the
 *  minimal result for `postToolResult`, or `null` when the tool id is not a
 *  project tool (letting other handlers take it). */
export async function handleProjectToolRequest(
  req: { request_id: string; tool_call_id?: string; tool_id: string; args: Record<string, unknown> },
): Promise<unknown | null> {
  if (!isProjectTool(req.tool_id)) return null
  if (!currentProject) {
    return { error: 'no project folder is open — open a project to inspect its files' }
  }
  // Normalize model-provided args: some models nest them ({args: {...}}) or
  // stringify them. Recover the common shapes so 'missing path' errors don't
  // come from transport when the model actually did supply a path.
  let args: Record<string, unknown> = { ...(req.args ?? {}) }
  if (!args['path'] && !args['dir'] && !args['pattern']) {
    const nested = args['args'] ?? args['arguments'] ?? args['parameters'] ?? args['input']
    if (nested && typeof nested === 'object') args = { ...(nested as Record<string, unknown>) }
  }
  if (!args['path']) {
    for (const k of ['file_path', 'filepath', 'file', 'filename', 'rel', 'target_file']) {
      if (args[k] != null) {
        args['path'] = args[k]
        break
      }
    }
  }
  if (!args['dir']) {
    for (const k of ['directory', 'folder', 'path']) {
      if (args[k] != null && req.tool_id === 'list_project_files') {
        args['dir'] = args[k]
        break
      }
    }
  }
  if (!args['pattern']) {
    for (const k of ['query', 'search', 'regex']) {
      if (args[k] != null) {
        args['pattern'] = args[k]
        break
      }
    }
  }
  for (const key of ['path', 'dir', 'pattern'] as const) {
    const v = args[key]
    if (v != null && typeof v !== 'string') args = { ...args, [key]: String(v) }
  }
  const result = await runProjectTool(req.tool_id, args)
  try { resultListener?.(req.tool_id, args, result, req.tool_call_id) } catch { /* view errors never block tool results */ }
  return result
}

/** The project-aware context lines prepended to the turn context when a
 *  project is open. Sent as `user`-role context (stateless `/api/chat/infer`
 *  rejects client-supplied `system` roles to preserve the trust boundary). */
export function projectContextLines(): { role: 'user'; content: string } | null {
  if (!currentProject) return null
  const info = cachedInfo as
    | {
        name?: string
        source_dirs?: string[]
        manifests?: string[]
        entry_points?: string[]
        kinds?: { language?: string; frameworks?: string[]; package_manager?: string | null }[]
        file_count?: number
      }
    | null
  const lines: string[] = []
  lines.push(`[Desktop workspace open: "${currentProject.name}" (root: ${currentProject.path})]`)
  if (info) {
    const kinds = (info.kinds ?? [])
      .map(
        (k) =>
          `${k.language}${k.frameworks?.length ? ` (${k.frameworks.join(', ')})` : ''}${
            k.package_manager ? ` via ${k.package_manager}` : ''
          }`,
      )
      .join('; ')
    if (kinds) lines.push(`Stack: ${kinds}.`)
    if (info.entry_points?.length) lines.push(`Likely entry points: ${info.entry_points.join(', ')}.`)
    if (info.source_dirs?.length) lines.push(`Source directories: ${info.source_dirs.join(', ')}.`)
    if (info.manifests?.length) lines.push(`Manifests: ${info.manifests.join(', ')}.`)
    if (typeof info.file_count === 'number') {
      lines.push(`Approximately ${info.file_count} readable files (build outputs and secrets excluded).`)
    }
  }
  lines.push(
    'You can inspect this project with read-only tools: get_project_structure (overview), ' +
      'list_project_files (dir listing, args: dir), read_project_file (args: path), ' +
      'search_project_files (args: pattern), get_project_info. ' +
      'Discover which files matter with these tools rather than assuming; cite real file paths ' +
      'and line numbers when explaining findings. Results from earlier tool calls in this turn remain valid.',
  )
  return { role: 'user', content: lines.join('\n') }
}

/**
 * Enable the project tool bridge for this turn. Project-tool requests arriving
 * over the existing `client_tool_request` SSE event execute through the Tauri
 * backend and post results back with the same `postToolResult` path the
 * local-data tools use. The previous local-data handler is preserved and
 * chained: non-project tool ids fall through to it.
 */
export function enableProjectToolBridge(onActivity?: (activity: string) => void): void {
  setProjectActivityListener((activity) => {
    try {
      onActivity?.(activity)
    } catch {
      /* activity UI errors never break tool execution */
    }
  })
  // Capture the local-data handler BEFORE replacing it, so non-project tool ids
  // (personal memory, task tools, documents) still execute through it.
  const previous = getLocalToolHandler()
  setLocalToolHandler((req) => {
    if (isProjectTool(req.tool_id)) {
      void (async () => {
        const result = await handleProjectToolRequest(req)
        await postToolResult(req.request_id, result)
      })()
      return
    }
    previous?.(req)
  })
}

/** Disable the project bridge (restores the plain local-data handler). */
export function disableProjectToolBridge(): void {
  setProjectActivityListener(null)
}
