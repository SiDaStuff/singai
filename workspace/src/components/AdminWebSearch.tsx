// Admin → Tools → Web search budgets.
//
// The monthly Tavily allowance is a hard provider limit, so it must be tunable
// without a redeploy. These values live in app_config and are read by the tool on
// every call; the environment remains the fallback.
import { useEffect, useState } from 'react'
import { adminApi, type WebSearchConfig } from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'

const inputCls =
  'w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400'

export function WebSearchSettings() {
  const [cfg, setCfg] = useState<WebSearchConfig | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const toast = useToast()

  useEffect(() => {
    void adminApi.getWebSearchConfig().then(setCfg).catch((e) => setErr(errorMessage(e)))
  }, [])

  const save = async () => {
    if (!cfg) return
    setSaving(true)
    setErr(null)
    try {
      setCfg(await adminApi.setWebSearchConfig(cfg))
      toast.success('Web search budgets saved')
    } catch (e) {
      setErr(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  if (!cfg) return null

  return (
    <div className="rounded-xl border border-surface-2 bg-surface-1 p-4" data-testid="web-search-settings">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink-900">Web search credit budgets</h3>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
          cfg.api_key_configured ? 'bg-green-500/15 text-green-600' : 'bg-surface-3 text-ink-400'
        }`}>{cfg.api_key_configured ? 'Key configured' : 'No key'}</span>
      </div>
      <p className="mb-3 text-[12px] text-ink-400">
        Only searches that actually spend a provider credit count against these
        budgets. A rejected or retried call never consumes one.
      </p>
      {err && <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{err}</div>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Global monthly credits</span>
          <input
            type="number"
            value={cfg.global_credit_limit}
            onChange={(e) => setCfg({ ...cfg, global_credit_limit: Number(e.target.value) })}
            className={inputCls}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Per-account monthly credits</span>
          <input
            type="number"
            value={cfg.per_user_credit_limit}
            onChange={(e) => setCfg({ ...cfg, per_user_credit_limit: Number(e.target.value) })}
            className={inputCls}
          />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink-700">Cache TTL (seconds)</span>
          <input
            type="number"
            value={cfg.cache_ttl_seconds}
            onChange={(e) => setCfg({ ...cfg, cache_ttl_seconds: Number(e.target.value) })}
            className={inputCls}
          />
        </label>
        <label className="flex items-start gap-2 self-end text-sm text-ink-700">
          <input
            type="checkbox"
            className="mt-1"
            checked={cfg.allow_cache_when_exhausted}
            onChange={(e) => setCfg({ ...cfg, allow_cache_when_exhausted: e.target.checked })}
          />
          <span>
            Keep serving cached results after the budget is exhausted
            <span className="block text-[11px] text-ink-400">Never spends a new credit.</span>
          </span>
        </label>
      </div>
      <button
        onClick={() => void save()}
        disabled={saving}
        className="mt-3 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50"
      >
        {saving ? 'Saving…' : 'Save budgets'}
      </button>
    </div>
  )
}
