import { useEffect, useState, type ReactNode } from 'react'
import { Plus, Trash2, X } from 'lucide-react'
import { workspaceApi, type McpConfigItem, type McpSnapshot } from '../lib/workspaceBridge'
import { updateMcpSnapshot, isClientServer } from '../lib/mcpTools'
import {
  loadClientConfig,
  upsertClientServer,
  removeClientServer,
  discoverClientServers,
  type ClientMcpConfig,
} from '../lib/mcpClient'

const example = JSON.stringify([{ name: 'local', transport: 'stdio', command: ['node', 'C:\\path\\to\\server.js'], env: {}, enabled: true, timeout_secs: 30 }, { name: 'remote', transport: 'http', url: 'https://example.com/mcp', headers: {}, enabled: false }], null, 2)
const field = 'w-full rounded-lg border border-surface-3 bg-surface-0 p-2 text-xs text-ink-900'

type Transport = 'stdio' | 'http'

interface DraftServer {
  name: string
  transport: Transport
  url: string
  command: string
  accessToken: string
  enabled: boolean
  timeout_secs: number
}

function emptyDraft(): DraftServer {
  return { name: '', transport: 'http', url: '', command: '', accessToken: '', enabled: true, timeout_secs: 30 }
}

export function McpSettings() {
  // Remote (http) servers live in the browser; stdio servers stay in Tauri. We
  // keep both configs in view and merge their status for display.
  const [clientConfig, setClientConfig] = useState<ClientMcpConfig[]>([])
  const [rustConfig, setRustConfig] = useState<McpConfigItem[]>([])
  const [status, setStatus] = useState<McpSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [server, setServer] = useState('')
  const [method, setMethod] = useState('tools/list')
  const [params, setParams] = useState('{}')
  const [result, setResult] = useState('')
  const [draft, setDraft] = useState<DraftServer>(emptyDraft())
  const [showAdd, setShowAdd] = useState(false)

  useEffect(() => {
    let active = true
    const client = loadClientConfig()
    setClientConfig(client)
    void workspaceApi.getMcpConfig().then((configs) => {
      if (active) setRustConfig(configs.filter((c) => c.transport !== 'http'))
    }).catch((e) => { if (active) setError(String(e)) })
    void refreshStatus().then((snap) => { if (active) { setStatus(snap) } }).catch((e) => { if (active) setError(String(e)) })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const allServers = [
    ...clientConfig.map((c) => ({ name: c.name, transport: 'http' as const, url: c.url, enabled: c.enabled, headers: c.headers, timeout_secs: c.timeout_secs })),
    ...rustConfig,
  ]

  async function refreshStatus(): Promise<McpSnapshot> {
    const [clientSnap, rustSnap] = await Promise.all([
      discoverClientServers().catch(() => ({ servers: [], tools: [], errors: [] } as McpSnapshot)),
      workspaceApi.getMcpStatus().catch(() => ({ servers: [], tools: [], errors: [] } as McpSnapshot)),
    ])
    const clientNames = new Set(clientSnap.servers.map((s) => s.name))
    const merged: McpSnapshot = {
      servers: [...clientSnap.servers, ...rustSnap.servers.filter((s) => !clientNames.has(s.name))],
      tools: [...clientSnap.tools, ...rustSnap.tools],
      errors: [...clientSnap.errors, ...rustSnap.errors],
    }
    updateMcpSnapshot(merged)
    return merged
  }

  async function save(reconnect = false) {
    setBusy(true); setError('')
    try {
      // http servers are stored client-side; only stdio goes to Tauri.
      const stdio = rustConfig
      const snap = await refreshStatus()
      if (reconnect) { /* stdio reconnects via the refresh above */ }
      if (stdio.some((c) => c.transport === 'stdio')) {
        await workspaceApi.setMcpConfig(stdio).catch(() => undefined)
      }
      setStatus(snap)
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }

  async function addServer() {
    setBusy(true); setError('')
    try {
      if (allServers.some((c) => c.name === draft.name.trim())) throw new Error(`A server named "${draft.name}" already exists.`)
      if (draft.transport === 'http') {
        if (!/^https?:\/+/.test(draft.url.trim())) throw new Error('Server URL must be http(s).')
        const headers: Record<string, string> = draft.accessToken.trim()
          ? { 'Authorization': `Bearer ${draft.accessToken.trim()}` }
          : {}
        upsertClientServer({ name: draft.name.trim(), url: draft.url.trim().replace(/\/+$/, ''), headers, enabled: draft.enabled, timeout_secs: draft.timeout_secs })
        setClientConfig(loadClientConfig())
      } else {
        const configs = [...rustConfig, { name: draft.name.trim(), transport: 'stdio', command: draft.command.split(/\s+/).filter(Boolean), headers: {} as Record<string, string>, enabled: draft.enabled, timeout_secs: draft.timeout_secs } as McpConfigItem]
        setRustConfig(configs)
        await workspaceApi.setMcpConfig(configs)
      }
      setDraft(emptyDraft()); setShowAdd(false)
      setStatus(await refreshStatus())
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }

  async function removeServer(name: string) {
    setError('')
    try {
      if (isClientServer(name)) {
        removeClientServer(name)
        setClientConfig(loadClientConfig())
      } else {
        const configs = rustConfig.filter((c) => c.name !== name)
        setRustConfig(configs)
        await workspaceApi.setMcpConfig(configs)
      }
      setStatus(await refreshStatus())
    } catch (e) { setError(String(e)) }
  }

  async function inspect() {
    setBusy(true); setError('')
    try {
      const value: unknown = JSON.parse(params)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Parameters must be a JSON object')
      const output = isClientServer(server)
        ? await (await import('../lib/mcpClient')).clientMcpRequest(server, method, value as Record<string, unknown>)
        : await workspaceApi.mcpRequest(server, method, value as Record<string, unknown>)
      setResult(JSON.stringify(output, null, 2))
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }

  const configNames = allServers.map((c) => c.name)

  return <section className="space-y-4 border-t border-surface-3 pt-4">
    <div className="flex items-center justify-between">
      <h3 className="text-xs font-medium uppercase tracking-wide text-ink-400">MCP servers</h3>
      <button type="button" onClick={() => setShowAdd((s) => !s)} disabled={busy}
        className="flex items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50">
        {showAdd ? <X size={12} /> : <Plus size={12} />}{showAdd ? 'Cancel' : 'Add a server'}
      </button>
    </div>

    {showAdd && (
      <div className="space-y-3 rounded-xl border border-brand-400/40 bg-surface-2/50 p-3" data-testid="mcp-add-form">
        <FormLabel>Name</FormLabel>
        <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="My search server" className={field} data-testid="mcp-add-name" />

        <FormLabel>Transport</FormLabel>
        <div className="flex flex-wrap gap-2">
          {(['http', 'stdio'] as Transport[]).map((t) => (
            <button key={t} type="button" onClick={() => setDraft({ ...draft, transport: t })} data-testid={`mcp-transport-${t}`}
              className={`rounded-lg border px-3 py-1.5 text-xs ${draft.transport === t ? 'border-brand-500 bg-brand-600/10 text-brand-700' : 'border-surface-3 text-ink-600 hover:bg-surface-2'}`}>
              {t === 'http' ? 'Streamable HTTP' : 'Local (stdio)'}
            </button>
          ))}
        </div>
        {draft.transport === 'http' ? (
          <>
            <FormLabel>Server URL</FormLabel>
            <input value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} placeholder="https://example.com/mcp" className={field} data-testid="mcp-add-url" />
            <FormLabel>Access token (optional)</FormLabel>
            <input value={draft.accessToken} type="password" onChange={(e) => setDraft({ ...draft, accessToken: e.target.value })} placeholder="Bearer token for Authorization header" className={field} data-testid="mcp-add-token" />
          </>
        ) : (
          <>
            <FormLabel>Executable + arguments</FormLabel>
            <input value={draft.command} onChange={(e) => setDraft({ ...draft, command: e.target.value })} placeholder='node C:\path\to\server.js' className={field} data-testid="mcp-add-command" />
          </>
        )}
        <label className="flex items-center gap-2 text-xs text-ink-700">
          <input type="checkbox" className="accent-brand-600" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} data-testid="mcp-add-enabled" />
          Connect on save
        </label>
        <button type="button" onClick={() => void addServer()} disabled={busy || !draft.name.trim()}
          className="rounded-lg bg-brand-600 px-3 py-2 text-xs font-medium text-white disabled:opacity-50" data-testid="mcp-add-submit">
          {busy ? 'Saving…' : 'Add server'}
        </button>
      </div>
    )}

    <p className="text-xs text-ink-400">Remote (Streamable HTTP) servers connect <strong>directly from your browser</strong> — their URL and access token stay on this device and never pass through the Sing AI backend. Local (stdio) servers run with your account permissions, outside the project folder boundary.</p>

    <p className="text-xs text-ink-400">Tip: the request timeout is <code className="rounded bg-surface-2 px-1">timeout_secs</code> in <code className="rounded bg-surface-2 px-1">mcp_servers.json</code> (default 30s, max 120). Slow tool servers — game-engine bridges like Unity MCP or Blender MCP, which render, compile or wait for play mode — should use <strong>120</strong>, or long calls will be reported as timeouts.</p>

    {/* Existing servers */}
    {status?.servers && status.servers.length > 0 && (
      <ul className="space-y-2">
        {status.servers.map((s) => (
          <li key={s.name} className="flex items-start justify-between gap-3 rounded-lg border border-surface-3 p-2 text-xs text-ink-700">
            <div className="min-w-0">
              <strong>{s.name}</strong> · {s.status} · {s.tools} tools
              {s.error && <p className="mt-1 break-words text-red-600">{s.error}</p>}
            </div>
            <button type="button" onClick={() => void removeServer(s.name)} disabled={busy} title={`Remove ${s.name}`}
              className="shrink-0 rounded p-1 text-ink-400 hover:bg-surface-2 hover:text-red-600" data-testid={`mcp-remove-${s.name}`}>
              <Trash2 size={13} />
            </button>
          </li>
        ))}
      </ul>
    )}

    <div className="flex gap-2">
      <button disabled={busy} className="rounded-lg bg-brand-600 px-3 py-2 text-xs text-white disabled:opacity-50" onClick={() => void save()}>{busy ? 'Working…' : 'Save and connect'}</button>
      <button disabled={busy} className="rounded-lg border border-surface-3 px-3 py-2 text-xs text-ink-700 disabled:opacity-50" onClick={() => void save(true)}>Reconnect saved servers</button>
    </div>

    {configNames.length > 0 && <details className="text-xs text-ink-700"><summary className="cursor-pointer">All configured servers</summary>
      <ul className="mt-2 space-y-1">
        {allServers.map((c) => (
          <li key={c.name} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/50 px-2.5 py-1.5">
            <span className="min-w-0 truncate"><strong className="text-ink-800">{c.name}</strong> <span className="text-ink-400">· {c.transport === 'http' ? 'remote (browser)' : 'stdio (local)'}</span>{c.transport === 'http' && <span className="ml-1 break-all text-[10px] text-ink-400">{c.url}</span>}</span>
          </li>
        ))}
      </ul>
    </details>}

    {error && <p role="alert" className="break-words text-xs text-red-600">{error}</p>}

    <details className="text-xs text-ink-700"><summary className="cursor-pointer">Configuration example</summary><pre className="mt-2 overflow-auto whitespace-pre-wrap">{example}</pre></details>

    <details className="text-xs text-ink-700"><summary className="cursor-pointer">Browse tools, resources and prompts</summary>
      <div className="mt-2 space-y-2">
        <select aria-label="MCP server" className={field} value={server} onChange={(e) => setServer(e.target.value)}><option value="">Select server</option>{status?.servers.filter((s) => s.status === 'connected').map((s) => <option key={s.name}>{s.name}</option>)}</select>
        <select aria-label="MCP method" className={field} value={method} onChange={(e) => setMethod(e.target.value)}>{['tools/list', 'resources/list', 'resources/templates/list', 'resources/read', 'prompts/list', 'prompts/get', 'completion/complete', 'ping'].map((m) => <option key={m}>{m}</option>)}</select>
        <label className="block" htmlFor="mcp-params">Parameters (include cursor for the next page)</label>
        <textarea id="mcp-params" rows={3} className={`${field} font-mono`} value={params} onChange={(e) => setParams(e.target.value)} />
        <button disabled={busy || !server} className="rounded-lg border border-surface-3 px-3 py-2 disabled:opacity-50" onClick={() => void inspect()}>Send request</button>
        {result && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-2">{result}</pre>}
      </div>
    </details>
  </section>
}

function FormLabel({ children }: { children: ReactNode }) {
  return <label className="block text-xs font-medium text-ink-700">{children}</label>
}