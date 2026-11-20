// Admin → Endpoints: manage every inference endpoint from one place.
//
// All inference goes through ONE OpenAI-compatible adapter. An endpoint is a row
// (base URL + encrypted key + default model + timeout/retries + extra headers);
// adding one makes its models routable with no code change. Keys are encrypted at
// rest and never returned by the API.
import { useEffect, useState } from 'react'
import { adminApi, type AdminEndpoint } from '../lib/api'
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
      `Disable ${name}? Its stored key is cleared and its models stop routing. Conversation history is kept.`,
      { title: 'Disable endpoint', danger: true, confirmText: 'Disable' },
    )
    if (!ok) return
    try {
      await adminApi.deleteEndpoint(name)
      toast.success('Endpoint disabled')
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
              <th className="px-3 py-2">Default model</th>
              <th className="px-3 py-2">Key</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={6} className="px-3 py-4 text-sm text-ink-400">Loading…</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={6} className="px-3 py-4 text-sm text-ink-400">No endpoints configured.</td></tr>
            ) : (
              rows.map((r) => (
                <tr key={r.name} className="border-b border-surface-2 last:border-0 hover:bg-surface-1/50">
                  <td className="px-3 py-2">
                    <div className="font-medium text-ink-900">{r.label}</div>
                    <div className="font-mono text-xs text-ink-400">{r.name}</div>
                  </td>
                  <td className="max-w-[16rem] truncate px-3 py-2 font-mono text-xs text-ink-500" title={r.base_url}>{r.base_url}</td>
                  <td className="px-3 py-2 font-mono text-xs text-ink-500">{r.default_model}</td>
                  <td className="px-3 py-2 text-xs">
                    {r.api_key_configured
                      ? <span className="text-emerald-600">stored</span>
                      : <span className="text-ink-400">none</span>}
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
                      <button onClick={() => setEditing(r)} className="rounded p-1 text-[12px] text-brand-500 hover:bg-brand-500/10">Edit</button>
                      <button
                        onClick={() => void runTest(r.name)}
                        disabled={testing === r.name || !r.configured}
                        className="rounded p-1 text-[12px] text-ink-500 hover:bg-surface-2 disabled:opacity-40"
                      >
                        {testing === r.name ? 'Testing…' : 'Test'}
                      </button>
                      <button onClick={() => void remove(r.name)} className="rounded p-1 text-[12px] text-red-500 hover:bg-red-500/10">Disable</button>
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
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()

  const save = async () => {
    setBusy(true)
    setErr(null)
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
        // Only send a key when the admin typed one (empty = leave unchanged).
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      }
      if (isNew) {
        await adminApi.createEndpoint({ name, ...body })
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
    <div className="rounded-xl border border-surface-2 bg-surface-1 p-4">
      <h3 className="mb-3 text-sm font-semibold text-ink-900">{isNew ? 'New endpoint' : `Edit ${endpoint.name}`}</h3>
      {err && <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{err}</div>}
      <div className="grid gap-3 sm:grid-cols-2">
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
        <label className="block text-sm sm:col-span-2">
          <span className="mb-1 block font-medium text-ink-700">Extra headers (JSON object)</span>
          <textarea
            value={extraHeaders}
            onChange={(e) => setExtraHeaders(e.target.value)}
            rows={2}
            placeholder={'{"X-Organization": "acme"}'}
            className={`${inputCls} font-mono`}
          />
        </label>
        <label className="block text-sm sm:col-span-2">
          <span className="mb-1 block font-medium text-ink-700">Notes</span>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
        </label>
      </div>
      <div className="mt-3 flex gap-2">
        <button onClick={() => void save()} disabled={busy || (isNew && !name.trim())} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50">
          {busy ? 'Saving…' : 'Save endpoint'}
        </button>
        <button onClick={onDone} className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-600 hover:bg-surface-2">
          Cancel
        </button>
      </div>
    </div>
  )
}
