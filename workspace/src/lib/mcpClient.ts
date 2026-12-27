// Client-side MCP transport (browser only).
//
// Remote MCP servers (transport `"http"`) are meant to be reached *from the
// client's browser*, not through the Sing AI Rust backend — the endpoint URL and
// any auth token stay here in the webview's localStorage and never touch the
// backend process. This module speaks the MCP Streamable HTTP transport directly:
//   * POST each JSON-RPC message to the endpoint with `Accept:
//     application/json, text/event-stream`;
//   * follow `mcp-session-id` and `MCP-Protocol-Version` headers;
//   * read either a JSON body or an SSE stream (decoded with the same SSE rules
//     the chat stream uses) for a single request's response.
//
// Bounds mirror the Rust client: a 4 MiB response cap and a 1–120 s timeout.
// Local stdio servers cannot run in the browser, so they keep using the Tauri
// backend (`workspaceApi`); this module only serves `transport === 'http'`.

import type { McpConfigItem, McpToolInfo, McpSnapshot } from './workspaceBridge'
import { version as appVersion } from '../../package.json'

const LIMIT = 4 * 1024 * 1024

/** A single configured remote MCP server, held client-side only. */
export interface ClientMcpConfig {
  name: string
  url: string
  headers: Record<string, string>
  enabled: boolean
  timeout_secs: number
}

const STORE_KEY = 'singai:mcp:client'

export function loadClientConfig(): ClientMcpConfig[] {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isClientConfig)
  } catch {
    return []
  }
}

export function saveClientConfig(configs: ClientMcpConfig[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(configs))
  } catch {
    /* storage unavailable */
  }
}

function isClientConfig(v: unknown): v is ClientMcpConfig {
  if (!v || typeof v !== 'object') return false
  const c = v as Record<string, unknown>
  return typeof c.name === 'string' && typeof c.url === 'string' && typeof c.headers === 'object'
}

export interface McpHttpSession {
  url: string
  headers: Record<string, string>
  session: string | null
  version: string | null
  timeout: number
}

function makeSession(c: ClientMcpConfig): McpHttpSession {
  return { url: c.url, headers: c.headers, session: null, version: null, timeout: c.timeout_secs || 30 }
}

/** POST one JSON-RPC message; return the parsed response value. */
async function mcpPost(session: McpHttpSession, message: Record<string, unknown>): Promise<unknown | null> {
  const headers: Record<string, string> = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    ...session.headers,
  }
  if (session.session) headers['Mcp-Session-Id'] = session.session
  if (session.version) headers['MCP-Protocol-Version'] = session.version

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), session.timeout * 1000)
  let res: Response
  try {
    res = await fetch(session.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    throw new Error(`MCP HTTP request failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  clearTimeout(timer)

  if (res.status === 404 && session.session) {
    session.session = null
    session.version = null
    throw new Error('MCP session expired')
  }
  if (!res.ok) {
    throw new Error(`MCP HTTP status ${res.status}`)
  }
  const sessionId = res.headers.get('mcp-session-id')
  if (sessionId) session.session = sessionId
  const version = res.headers.get('mcp-protocol-version')
  if (version) session.version = version

  // Notification (no id): no response expected.
  if (message.id == null || message.method == null) return null

  const ctype = res.headers.get('content-type') || ''
  const isSse = ctype.startsWith('text/event-stream')
  if (isSse) {
    return readSseResponse(res.body, message.id)
  }
  const buf = await res.arrayBuffer()
  if (buf.byteLength > LIMIT) throw new Error('MCP response exceeds 4 MiB')
  const text = new TextDecoder().decode(buf)
  if (!text.trim()) return null
  const parsed = JSON.parse(text)
  if (parsed?.id != null && String(parsed.id) !== String(message.id)) {
    throw new Error('MCP response id mismatch')
  }
  return parsed
}

/** Read a single SSE response body for `id`, handling callbacks inline. */
async function readSseResponse(body: ReadableStream<Uint8Array> | null, id: unknown): Promise<unknown | null> {
  if (!body) return null
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let result: unknown | null = null
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const data = parseSseFrame(frame)
        if (data == null) continue
        const parsed = safeParse(data)
        if (!parsed) continue
        // A server->client request (ping or capability-not-supported) — respond
        // inline like the Rust client does, or ignore.
        if (parsed.method) continue
        if (parsed.id != null && String(parsed.id) === String(id)) {
          result = parsed
        }
        if (result != null && (result as { result?: unknown }).result !== undefined) return result
      }
    }
  } finally {
    reader.releaseLock()
  }
  if (result != null) return result
  throw new Error('MCP server timed out or disconnected')
}

/** Extract the `data:` payload of one SSE frame (single result). */
function parseSseFrame(frame: string): string | null {
  const dataChunks: string[] = []
  for (const raw of frame.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('data:')) {
      const v = line.slice(5)
      dataChunks.push(v.startsWith(' ') ? v.slice(1) : v)
    }
  }
  return dataChunks.length ? dataChunks.join('\n') : null
}

function safeParse(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

/** A live session registry keyed by server name for the duration of a request. */
const sessions = new Map<string, McpHttpSession>()

function getSession(name: string, cfg: ClientMcpConfig): McpHttpSession {
  let s = sessions.get(name)
  if (!s) { s = makeSession(cfg); sessions.set(name, s) }
  return s
}

/** Perform one MCP request over HTTP fully from the browser. */
export async function clientMcpRequest(server: string, method: string, params: Record<string, unknown>): Promise<unknown> {
  const cfg = loadClientConfig().find((c) => c.name === server)
  if (!cfg || !cfg.enabled) throw new Error(`MCP server "${server}" is not configured in the browser`)
  const session = getSession(server, cfg)
  const msg: Record<string, unknown> = { jsonrpc: '2.0', id: nextId(), method, params: params ?? {} }
  const res = await mcpPost(session, msg)
  if (res && (res as Record<string, unknown>).error) {
    const e = (res as Record<string, unknown>).error as Record<string, unknown>
    throw new Error(`MCP RPC error ${e.code}: ${String(e.message ?? 'server error')}`)
  }
  return (res as Record<string, unknown>)?.result ?? null
}

let idCounter = 1
function nextId(): number { return idCounter++ }

/** Discover the available client-side (http) MCP servers and their tools. */
export async function discoverClientServers(): Promise<McpSnapshot> {
  const servers = loadClientConfig().filter((c) => c.enabled)
  const tools: McpToolInfo[] = []
  const statuses: { name: string; status: 'connected' | 'disabled' | 'disconnected' | 'error'; error?: string | null; tools: number; capabilities: Record<string, unknown>; server_info: unknown }[] = []
  const errors: string[] = []
  for (const cfg of servers) {
    try {
      const session = getSession(cfg.name, cfg)
      const initResp = (await mcpPost(session, { jsonrpc: '2.0', id: nextId(), method: 'initialize', params: {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'sing-ai', version: appVersion },
      } })) as Record<string, unknown>
      const initResult = (initResp?.result as Record<string, unknown>) ?? {}
      const version = initResult.protocolVersion
      session.version = version ? String(version) : session.version
      // Notify that the session is initialized (Rust client sends this too).
      await mcpPost(session, { jsonrpc: '2.0', method: 'notifications/initialized' })
      // Discover tools.
      let toolList: unknown = await mcpPost(session, { jsonrpc: '2.0', id: nextId(), method: 'tools/list', params: {} })
      // Follow pagination.
      let cursor: string | undefined = undefined
      const list = (toolList as Record<string, unknown>)?.result as Record<string, unknown> | undefined
      cursor = list?.nextCursor ? String(list.nextCursor) : undefined
      const allTools: McpToolInfo[] = []
      for (const t of (list?.tools as McpToolInfo[]) ?? []) allTools.push({ ...t, server: cfg.name })
      while (cursor) {
        const next = await mcpPost(session, { jsonrpc: '2.0', id: nextId(), method: 'tools/list', params: { cursor } })
        const nResult = (next as Record<string, unknown>)?.result as Record<string, unknown> | undefined
        for (const t of (nResult?.tools as McpToolInfo[]) ?? []) allTools.push({ ...t, server: cfg.name })
        cursor = nResult?.nextCursor ? String(nResult.nextCursor) : undefined
      }
      tools.push(...allTools)
      statuses.push({ name: cfg.name, status: 'connected', error: null, tools: allTools.length, capabilities: (initResult.capabilities as Record<string, unknown>) ?? {}, server_info: initResult.serverInfo ?? null })
    } catch (e) {
      statuses.push({ name: cfg.name, status: 'error', error: String(e), tools: 0, capabilities: {}, server_info: null })
      errors.push(`${cfg.name}: ${String(e)}`)
    }
  }
  return { servers: statuses, tools, errors }
}

/** Seed client-only http servers from the Tauri config (url/headers/enabled). */
export function seedClientFromConfig(configs: McpConfigItem[]): void {
  const http = configs
    .filter((c) => c.transport === 'http' && c.url)
    .map((c) => ({
      name: c.name,
      url: c.url as string,
      headers: c.headers ?? {},
      enabled: c.enabled ?? true,
      timeout_secs: c.timeout_secs ?? 30,
    }))
  saveClientConfig(http)
  // Reset stale sessions after a config change.
  sessions.clear()
}

/** Merge a client-only server change (add/remove/enable) back into storage. */
export function upsertClientServer(cfg: ClientMcpConfig): void {
  const all = loadClientConfig().filter((c) => c.name !== cfg.name)
  all.push(cfg)
  saveClientConfig(all)
}

export function removeClientServer(name: string): void {
  saveClientConfig(loadClientConfig().filter((c) => c.name !== name))
  sessions.delete(name)
}
