// Admin → Endpoints: manage every inference endpoint from one place.
//
// All inference goes through ONE OpenAI-compatible adapter. An endpoint is a row
// (base URL + encrypted key + default model + timeout/retries + extra headers);
// adding one makes its models routable with no code change. Keys are encrypted at
// rest and never returned by the API.
import { useEffect, useState } from 'react'
import { adminApi, type AdminEndpoint, type AdminProviderKey } from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'

const inputCls =
  'w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400'

export function EndpointsTab() {
  const [rows, setRows] = useState<AdminEndpoint[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<AdminEndpoint | 'new' | null>(null)
  const [testing, setTesting] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; note?: string }>>({})
  /** The endpoint whose extra API keys are being managed. */
  const [keyManager, setKeyManager] = useState<AdminEndpoint | null>(null)
  const toast = useToast()
  const confirm = useConfirm()

  const refresh = () => {
    setLoading(true)
    adminApi
      .endpoints()
      .then(setRows)
      .catch((e) => setErr(errorMessage(e)))
      .finally(() => setLoading(false))
  }
  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const runTest = async (name: string) => {
    setTesting(name)
    try {
      const r = await adminApi.testEndpoint(name)
      setTestResult((p) => ({ ...p, [name]: r }))
      if (r.ok) toast.success(`${name} responded`)
      else toast.error(r.note ?? `${name} failed`)
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setTesting(null)
    }
  }

  const remove = async (name: string) => {
    const ok = await confirm(
      `Delete ${name}? Its stored key and settings are removed permanently. Endpoints still used by models cannot be deleted.`,
      { title: 'Delete endpoint', danger: true, confirmText: 'Delete' },
    )
    if (!ok) return
    try {
      await adminApi.deleteEndpoint(name)
      toast.success('Endpoint deleted')
      refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-ink-500">
          All inference goes through one OpenAI-compatible adapter. Add any endpoint
          (base URL + key + default model) and its models become routable. Keys are
          encrypted at rest and never returned by the API.
        </p>
        <button
          onClick={() => setEditing('new')}
          className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500"
        >
          New endpoint
        </button>
      </div>

      {err && <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{err}</div>}

      <div className="overflow-hidden rounded-xl border border-surface-2">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-surface-2 bg-surface-1 text-xs uppercase tracking-wide text-ink-400">
            <tr>
              <th className="px-3 py-2">Endpoint</th>
              <th className="px-3 py-2">Base URL</th>
              <th className="px-3 py-2">Chat API</th>
              <th className="px-3 py-2">Default model</th>
              <th className="px-3 py-2">Key</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={7} className="px-3 py-4 text-sm text-ink-400">Loading…</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={7} className="px-3 py-4 text-sm text-ink-400">No endpoints configured.</td></tr>
            ) : (
              rows.map((r) => (
                <tr key={r.name} className="border-b border-surface-2 last:border-0 hover:bg-surface-1/50">
                  <td className="px-3 py-2">
                    <div className="font-medium text-ink-900">{r.label}</div>
                    <div className="font-mono text-xs text-ink-400">{r.name}</div>
                  </td>
                  <td className="max-w-[16rem] truncate px-3 py-2 font-mono text-xs text-ink-500" title={r.base_url}>{r.base_url}</td>
                  <td className="px-3 py-2 text-xs text-ink-600">{r.chat_protocol === 'responses' ? 'Responses' : 'Chat Completions'}</td>
                  <td className="px-3 py-2 font-mono text-xs text-ink-500">{r.default_model}</td>
                  <td className="px-3 py-2 text-xs">
                    {r.api_key_configured
                      ? <span className="text-emerald-600">stored</span>
                      : <span className="text-ink-400">none</span>}
                    {(r.extra_key_count ?? 0) > 0 && (
                      <div className="text-[11px] text-brand-600">+{r.extra_key_count} rotation</div>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      r.configured ? 'bg-green-500/15 text-green-600' : 'bg-surface-3 text-ink-400'
                    }`}>{r.configured ? 'Ready' : r.enabled ? 'No key' : 'Disabled'}</span>
                    {testResult[r.name] && (
                      <div className={`mt-1 text-[11px] ${testResult[r.name].ok ? 'text-emerald-600' : 'text-red-500'}`}>
                        {testResult[r.name].ok ? 'test ok' : testResult[r.name].note}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex justify-end gap-1">
                      <button onClick={() => setEditing(r)} className="rounded p-1 text-[12px] text-brand-600 hover:bg-brand-500/10">Edit</button>
                      <button
                        onClick={() => setKeyManager(r)}
                        className="rounded p-1 text-[12px] text-ink-500 hover:bg-surface-2"
                        title="Manage extra API keys (Auto mode rotates through them)"
                      >
                        Keys
                      </button>
                      <button
                        onClick={() => void runTest(r.name)}
                        disabled={testing === r.name || !r.configured}
                        className="rounded p-1 text-[12px] text-ink-500 hover:bg-surface-2 disabled:opacity-40"
                      >
                        {testing === r.name ? 'Testing…' : 'Test'}
                      </button>
                      <button onClick={() => void remove(r.name)} className="rounded p-1 text-[12px] text-red-500 hover:bg-red-500/10">Delete</button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {editing !== null && (
        <EndpointEditor
          endpoint={editing}
          onDone={() => {
            setEditing(null)
            refresh()
          }}
        />
      )}

      {keyManager && (
        <ProviderKeyManager
          endpoint={keyManager}
          onClose={() => {
            setKeyManager(null)
            refresh()
          }}
        />
      )}
    </div>
  )
}

/** Manage extra API keys for one endpoint. Auto mode rotates through them on a
 *  transient failure, so a rate-limited or dead key never breaks the stream. */
function ProviderKeyManager({ endpoint, onClose }: { endpoint: AdminEndpoint; onClose: () => void }) {
  const [keys, setKeys] = useState<AdminProviderKey[]>([])
  const [apiKey, setApiKey] = useState('')
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()
  const confirm = useConfirm()

  const refresh = () => {
    adminApi
      .providerKeys(endpoint.name)
      .then(setKeys)
      .catch((e) => setErr(errorMessage(e)))
  }
  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint.name])

  const add = async () => {
    if (!apiKey.trim()) return
    setBusy(true)
    setErr(null)
    try {
      await adminApi.addProviderKey(endpoint.name, {
        api_key: apiKey.trim(),
        label: label.trim() || undefined,
      })
      setApiKey('')
      setLabel('')
      toast.success('API key added')
      refresh()
    } catch (e) {
      setErr(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const removeKey = async (key: AdminProviderKey) => {
    const ok = await confirm(`Delete this key for ${endpoint.name}? Auto mode will stop rotating through it.`, {
      title: 'Delete API key',
      danger: true,
      confirmText: 'Delete',
    })
    if (!ok) return
    try {
      await adminApi.deleteProviderKey(endpoint.name, key.id)
      toast.success('API key deleted')
      refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  const reorder = async (key: AdminProviderKey, dir: -1 | 1) => {
    const next = key.priority + dir
    if (next < 1) return
    try {
      await adminApi.setProviderKeyPriority(endpoint.name, key.id, next)
      refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  return (
    <div className="safe-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-1 text-lg font-semibold text-ink-900">API keys — {endpoint.label}</div>
        <p className="mb-4 text-[12px] text-ink-400">
          The endpoint's primary key (set in Edit) is always tried first. Extra keys
          are tried in order when one is rate-limited or fails, so Auto mode keeps
          streaming instead of erroring. Keys are encrypted and never shown.
        </p>
        {err && <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{err}</div>}

        {keys.length > 0 && (
          <div className="mb-4 overflow-hidden rounded-lg border border-surface-2">
            {keys.map((k) => (
              <div key={k.id} className="flex items-center gap-2 border-b border-surface-2 px-3 py-2 text-sm last:border-0">
                <span className="w-8 shrink-0 text-center text-[11px] tabular-nums text-ink-400">#{k.priority}</span>
                <span className="min-w-0 flex-1 truncate text-ink-700">
                  {k.label || 'API key'}
                  <span className="ml-2 text-[10px] text-ink-400">sk-…{String(k.id).padStart(4, '0')}</span>
                </span>
                <button
                  onClick={() => void reorder(k, -1)}
                  className="rounded p-1 text-ink-400 hover:bg-surface-3 hover:text-ink-700"
                  title="Try earlier"
                  aria-label="Try earlier"
                >
                  ↑
                </button>
                <button
                  onClick={() => void reorder(k, 1)}
                  className="rounded p-1 text-ink-400 hover:bg-surface-3 hover:text-ink-700"
                  title="Try later"
                  aria-label="Try later"
                >
                  ↓
                </button>
                <button
                  onClick={() => void removeKey(k)}
                  className="rounded p-1 text-ink-400 hover:bg-red-500/10 hover:text-red-500"
                  title="Delete key"
                  aria-label="Delete key"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        {keys.length === 0 && (
          <div className="mb-4 rounded-lg border border-surface-2 px-3 py-3 text-sm text-ink-400">
            No extra keys. Add one so Auto mode can fail over when the primary key
            is rate-limited.
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-[1fr_10rem_auto]">
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="sk-..."
            autoComplete="new-password"
            className={`${inputCls} font-mono`}
          />
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Label (optional)"
            className={inputCls}
          />
          <button
            onClick={() => void add()}
            disabled={busy || !apiKey.trim()}
            className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50"
          >
            {busy ? 'Adding…' : 'Add key'}
          </button>
        </div>

        <div className="mt-4 flex justify-end">
          <button onClick={onClose} className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2">
            Done
          </button>
        </div>
      </div>
    </div>
  )
}

function EndpointEditor({ endpoint, onDone }: { endpoint: AdminEndpoint | 'new'; onDone: () => void }) {
  const isNew = endpoint === 'new'
  const [name, setName] = useState(isNew ? '' : endpoint.name)
  const [label, setLabel] = useState(isNew ? '' : endpoint.label)
  const [baseUrl, setBaseUrl] = useState(isNew ? 'https://' : endpoint.base_url)
  const [defaultModel, setDefaultModel] = useState(isNew ? '' : endpoint.default_model)
  const [timeoutSeconds, setTimeoutSeconds] = useState(isNew ? 120 : endpoint.timeout_seconds)
  const [retryCount, setRetryCount] = useState(isNew ? 3 : endpoint.retry_count)
  const [enabled, setEnabled] = useState(isNew ? true : endpoint.enabled)
  const [sortOrder, setSortOrder] = useState(isNew ? 0 : endpoint.sort_order)
  const [notes, setNotes] = useState(isNew ? '' : endpoint.notes)
  const [extraHeaders, setExtraHeaders] = useState(isNew ? '' : endpoint.extra_headers)
  const [userAgent, setUserAgent] = useState(isNew ? '' : ((endpoint as { user_agent?: string }).user_agent ?? ''))
  const [operationPaths, setOperationPaths] = useState(isNew ? '' : (endpoint.operation_paths ?? ''))
  const [chatProtocol, setChatProtocol] = useState<'chat_completions' | 'responses'>(
    isNew ? 'chat_completions' : endpoint.chat_protocol ?? 'chat_completions',
  )
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()

  const customChatPath = (() => {
    try {
      const parsed: unknown = JSON.parse(operationPaths || '{}')
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const path = (parsed as Record<string, unknown>).chat
        if (typeof path === 'string' && path.trim()) return path
      }
    } catch {
      // Saving reports malformed advanced JSON with a field-specific message.
    }
    return chatProtocol === 'responses' ? '/responses' : '/chat/completions'
  })()

  const save = async () => {
    setErr(null)
    const normalizedName = name.trim().toLowerCase()
    if (isNew && !/^[a-z0-9_-]{1,48}$/.test(normalizedName)) {
      setErr('Use 1–48 lowercase letters, numbers, hyphens, or underscores for the endpoint name.')
      return
    }
    try {
      const url = new URL(baseUrl.trim())
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error()
    } catch {
      setErr('Enter a complete http:// or https:// base URL, including its host.')
      return
    }
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
      setErr('Timeout must be a whole number between 1 and 3600 seconds.')
      return
    }
    if (!Number.isInteger(retryCount) || retryCount < 1 || retryCount > 10) {
      setErr('Retries must be a whole number between 1 and 10.')
      return
    }
    if (!Number.isInteger(sortOrder)) {
      setErr('Sort order must be a whole number.')
      return
    }
    for (const [value, label] of [[extraHeaders, 'Extra headers'], [operationPaths, 'Custom operation paths']] as const) {
      if (!value.trim()) continue
      try {
        const parsed: unknown = JSON.parse(value)
        if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error()
      } catch {
        setErr(`${label} must be a valid JSON object.`)
        return
      }
    }
    setBusy(true)
    try {
      const body = {
        label: label || undefined,
        base_url: baseUrl,
        default_model: defaultModel || undefined,
        timeout_seconds: timeoutSeconds,
        retry_count: retryCount,
        enabled,
        sort_order: sortOrder,
        notes,
        extra_headers: extraHeaders,
        user_agent: userAgent.trim() || undefined,
        operation_paths: operationPaths,
        chat_protocol: chatProtocol,
        // Only send a key when the admin typed one (empty = leave unchanged).
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      }
      if (isNew) {
        await adminApi.createEndpoint({ name: normalizedName, ...body })
      } else {
        await adminApi.updateEndpoint(endpoint.name, body)
      }
      toast.success(isNew ? 'Endpoint created' : 'Endpoint updated')
      onDone()
    } catch (e) {
      setErr(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-4xl rounded-xl border border-surface-2 bg-surface-1 p-4 sm:p-5">
      <div className="mb-4 border-b border-surface-2 pb-3">
        <h3 className="text-base font-semibold text-ink-900">{isNew ? 'Add inference endpoint' : `Edit ${endpoint.name}`}</h3>
        <p className="mt-1 text-xs text-ink-500">Configure the API format, connection, and model routing. API keys are encrypted and never shown again.</p>
      </div>
      {err && <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{err}</div>}
      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Name (provider key)</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={!isNew}
            placeholder="my-endpoint"
            className={`${inputCls} font-mono disabled:opacity-60`}
          />
          <span className="mt-1 block text-[11px] text-ink-400">a-z, 0-9, '-' and '_'. Immutable after creation.</span>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Label</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My Endpoint" className={inputCls} />
        </label>
        <label className="block text-sm sm:col-span-2">
          <span className="mb-1 block font-medium text-ink-700">Base URL</span>
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" className={`${inputCls} font-mono`} />
          <span className="mt-1 block text-[11px] text-ink-500">
            For OpenAI-compatible image APIs, include <code>/v1</code> here. The default routes are
            {' '}<code>POST {baseUrl.replace(/\/+$/, '')}/images/generations</code> and
            {' '}<code>POST {baseUrl.replace(/\/+$/, '')}/images/edits</code>; custom operation paths can override them.
          </span>
        </label>
        <label className="block text-sm sm:col-span-2">
          <span className="mb-1 block font-medium text-ink-700">Chat API protocol</span>
          <select
            aria-label="Chat API protocol"
            value={chatProtocol}
            onChange={(e) => {
              const nextProtocol = e.target.value === 'responses' ? 'responses' : 'chat_completions'
              const previousDefaultPath = chatProtocol === 'responses' ? '/responses' : '/chat/completions'
              setOperationPaths((current) => {
                try {
                  const parsed: unknown = JSON.parse(current || '{}')
                  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return current
                  const paths = { ...(parsed as Record<string, unknown>) }
                  for (const operation of ['chat', 'vision']) {
                    if (paths[operation] === previousDefaultPath) delete paths[operation]
                  }
                  return Object.keys(paths).length ? JSON.stringify(paths) : ''
                } catch {
                  return current
                }
              })
              setChatProtocol(nextProtocol)
            }}
            className={inputCls}
          >
            <option value="chat_completions">Chat Completions</option>
            <option value="responses">Responses API</option>
          </select>
          <span className="mt-1 block text-[11px] text-ink-500">
            {chatProtocol === 'responses'
              ? 'Uses the Responses request format and event stream at /responses. Function tools and image inputs are supported.'
              : 'Uses the Chat Completions request format and event stream at /chat/completions.'}
          </span>
          <span className="mt-1 block font-mono text-[11px] text-ink-400">POST {baseUrl.replace(/\/+$/, '')}{customChatPath}</span>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Default model</span>
          <input value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} placeholder="my-endpoint/auto" className={`${inputCls} font-mono`} />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">API key {isNew ? '' : '(leave blank to keep)'}</span>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={isNew ? 'sk-...' : '********'}
            autoComplete="new-password"
            className={`${inputCls} font-mono`}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Timeout (seconds)</span>
          <input type="number" value={timeoutSeconds} onChange={(e) => setTimeoutSeconds(Number(e.target.value))} className={inputCls} />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Retries</span>
          <input type="number" value={retryCount} onChange={(e) => setRetryCount(Number(e.target.value))} className={inputCls} />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Sort order</span>
          <input type="number" value={sortOrder} onChange={(e) => setSortOrder(Number(e.target.value))} className={inputCls} />
        </label>
        <label className="flex items-center gap-2 self-end text-sm text-ink-700">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Enabled
        </label>
      </div>
      <details className="mt-4 rounded-lg border border-surface-2 px-3 py-2">
        <summary className="cursor-pointer select-none text-sm font-medium text-ink-700">Advanced settings</summary>
        <div className="mt-3 grid gap-x-4 gap-y-3 sm:grid-cols-2">
          <label className="block text-sm sm:col-span-2">
            <span className="mb-1 block font-medium text-ink-700">Extra headers (JSON object)</span>
            <textarea value={extraHeaders} onChange={(e) => setExtraHeaders(e.target.value)} rows={2} placeholder={'{"X-Organization": "acme"}'} className={`${inputCls} font-mono`} />
          </label>
          <label className="block text-sm sm:col-span-2">
            <span className="mb-1 block font-medium text-ink-700">User-Agent (optional)</span>
            <input value={userAgent} onChange={(e) => setUserAgent(e.target.value)} placeholder="Mozilla/5.0 ... or leave blank for default" className={`${inputCls} font-mono`} />
            <span className="mt-1 block text-[11px] text-ink-400">Some upstreams reject generic HTTP client User-Agents with 403. Set the exact User-Agent the provider accepts (e.g. a browser string). Blank sends the default.</span>
          </label>
          <label className="block text-sm sm:col-span-2">
            <span className="mb-1 block font-medium text-ink-700">Custom operation paths (JSON)</span>
            <textarea
              value={operationPaths}
              onChange={(e) => setOperationPaths(e.target.value)}
              rows={3}
              placeholder={`{"chat":"${chatProtocol === 'responses' ? '/responses' : '/chat/completions'}","vision":"${chatProtocol === 'responses' ? '/responses' : '/chat/completions'}","text_to_image":"/images/generations","image_to_image":"/images/edits","image_variation":"/images/variations"}`}
              className={`${inputCls} font-mono`}
            />
            <span className="mt-1 block text-[11px] text-ink-400">Leave blank to use the selected chat protocol and standard image operation paths.</span>
          </label>
          <label className="block text-sm sm:col-span-2">
            <span className="mb-1 block font-medium text-ink-700">Notes</span>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
          </label>
        </div>
      </details>
      <div className="mt-4 flex justify-end gap-2 border-t border-surface-2 pt-3">
        <button onClick={onDone} className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-600 hover:bg-surface-2">Cancel</button>
        <button onClick={() => void save()} disabled={busy || (isNew && !name.trim())} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50">
          {busy ? 'Saving…' : 'Save endpoint'}
        </button>
      </div>
    </div>
  )
}
