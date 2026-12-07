import { useEffect, useState } from 'react'
import { workspaceApi, type McpConfigItem, type McpSnapshot } from '../lib/workspaceBridge'
import { updateMcpSnapshot } from '../lib/mcpTools'

const example = JSON.stringify([{ name: 'local', transport: 'stdio', command: ['node', 'C:\\path\\to\\server.js'], env: {}, enabled: true, timeout_secs: 30 }, { name: 'remote', transport: 'http', url: 'https://example.com/mcp', headers: {}, enabled: false }], null, 2)
const field = 'w-full rounded-lg border border-surface-3 bg-surface-0 p-2 text-xs text-ink-900'
export function McpSettings() {
  const [text, setText] = useState('[]')
  const [status, setStatus] = useState<McpSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [server, setServer] = useState('')
  const [method, setMethod] = useState('tools/list')
  const [params, setParams] = useState('{}')
  const [result, setResult] = useState('')
  useEffect(() => {
    let active = true
    void workspaceApi.getMcpConfig().then((configs) => {
      if (active) { setText(JSON.stringify(configs, null, 2)); setLoaded(true) }
    }).catch((e) => { if (active) setError(String(e)) })
    void workspaceApi.getMcpStatus().then((snapshot) => {
      if (active) setStatus(snapshot)
    }).catch((e) => { if (active) setError(String(e)) })
    return () => { active = false }
  }, [])
  async function save(reconnect = false) {
    if (!loaded) return
    setBusy(true); setError('')
    try {
      let value: McpSnapshot
      if (reconnect) value = await workspaceApi.refreshMcpServers()
      else {
        const configs: unknown = JSON.parse(text)
        if (!Array.isArray(configs)) throw new Error('Configuration must be an array of servers')
        value = await workspaceApi.setMcpConfig(configs as McpConfigItem[])
      }
      setStatus(value); updateMcpSnapshot(value); setLoaded(true)
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }
  async function inspect() {
    setBusy(true); setError('')
    try {
      const value: unknown = JSON.parse(params)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Parameters must be a JSON object')
      const output = await workspaceApi.mcpRequest(server, method, value as Record<string, unknown>)
      setResult(JSON.stringify(output, null, 2))
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }
  return <section className="space-y-2 border-t border-surface-3 pt-4">
    <h3 className="text-xs font-medium uppercase tracking-wide text-ink-400">MCP servers</h3>
    <p className="text-xs text-ink-400">Connect trusted local programs over stdio or remote Streamable HTTP servers. Saving launches enabled servers. Local servers run with your account permissions, outside the project folder boundary.</p>
    <label className="block text-xs text-ink-700" htmlFor="mcp-config">Server configuration (JSON array)</label>
    <textarea id="mcp-config" rows={12} className={`${field} font-mono`} value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
    <p className="text-xs text-ink-400">Commands use an executable and separate arguments. On Windows use node.exe or an explicit executable; wrap .cmd launchers with cmd.exe /c. Optional fields: env, cwd (absolute folder), headers, enabled, timeout_secs (1–120). Credentials are stored in the local app configuration file; they are never included in chat context.</p>
    <details className="text-xs text-ink-400"><summary className="cursor-pointer">Configuration example</summary><pre className="mt-2 overflow-auto whitespace-pre-wrap">{example}</pre></details>
    <div className="flex gap-2">
      <button disabled={busy || !loaded} className="rounded-lg bg-brand-600 px-3 py-2 text-xs text-white disabled:opacity-50" onClick={() => void save()}>{busy ? 'Working…' : 'Save and connect'}</button>
      <button disabled={busy || !loaded} className="rounded-lg border border-surface-3 px-3 py-2 text-xs text-ink-700 disabled:opacity-50" onClick={() => void save(true)}>Reconnect saved servers</button>
    </div>
    {error && <p role="alert" className="break-words text-xs text-red-600">{error}</p>}
    <div aria-live="polite" className="space-y-2">{status?.servers.map((s) => <div key={s.name} className="rounded-lg border border-surface-3 p-2 text-xs text-ink-700"><strong>{s.name}</strong> · {s.status} · {s.tools} tools{s.error && <p className="mt-1 break-words text-red-600">{s.error}</p>}</div>)}</div>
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
