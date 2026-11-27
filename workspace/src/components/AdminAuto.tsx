// Admin → Auto: full control over how Auto mode picks a model.
//
// Auto is a deterministic server-side router: it scores every model the user is
// granted and enabled for, then picks the best one. Nothing here calls a model.
// Every weight, tie-break and eligibility rule the router uses is editable here,
// plus per-effort profiles so Low can prefer speed while Ultra prefers reasoning.
import { useEffect, useState } from 'react'
import { adminApi, type AdminModel, type AutoRouterConfig } from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'

const inputCls =
  'w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400'

export function AutoTab() {
  const [config, setConfig] = useState<AutoRouterConfig | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [models, setModels] = useState<AdminModel[]>([])
  const [approved, setApproved] = useState<number[]>([])
  const [approvedSaving, setApprovedSaving] = useState(false)
  const toast = useToast()

  useEffect(() => {
    void adminApi.getAutoConfig().then(setConfig).catch((e) => setError(errorMessage(e)))
    void adminApi.models().then(setModels).catch(() => setModels([]))
    void adminApi.getAutoModels().then(setApproved).catch(() => setApproved([]))
  }, [])

  /** Add a model at the end of the priority list (lowest priority). */
  const addApproved = (id: number) => {
    setApproved((cur) => (cur.includes(id) ? cur : [...cur, id]))
  }

  /** Remove a model from the approved/priority list. */
  const removeApproved = (id: number) => {
    setApproved((cur) => cur.filter((x) => x !== id))
  }

  /** Swap a model with its neighbour, giving it higher (-1) or lower (+1) priority. */
  const moveApproved = (idx: number, dir: -1 | 1) => {
    setApproved((cur) => {
      const next = [...cur]
      const j = idx + dir
      if (j < 0 || j >= next.length) return cur
      ;[next[idx], next[j]] = [next[j], next[idx]]
      return next
    })
  }

  const saveApproved = async () => {
    setApprovedSaving(true)
    try {
      setApproved(await adminApi.setAutoModels(approved))
      toast.success('Auto model list saved')
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setApprovedSaving(false)
    }
  }

  const num = (key: keyof AutoRouterConfig, label: string, hint?: string) => (
    <label className="block text-sm">
      <span className="mb-1 block font-medium text-ink-700">{label}</span>
      <input
        type="number"
        value={Number(config?.[key] ?? 0)}
        onChange={(e) => config && setConfig({ ...config, [key]: Number(e.target.value) })}
        className={inputCls}
      />
      {hint && <span className="mt-1 block text-[11px] text-ink-400">{hint}</span>}
    </label>
  )

  const check = (key: keyof AutoRouterConfig, label: string, hint?: string) => (
    <label className="flex items-start gap-2 text-sm text-ink-700">
      <input
        type="checkbox"
        className="mt-1"
        checked={Boolean(config?.[key])}
        onChange={(e) => config && setConfig({ ...config, [key]: e.target.checked })}
      />
      <span>
        {label}
        {hint && <span className="block text-[11px] text-ink-400">{hint}</span>}
      </span>
    </label>
  )

  const profileSelect = (level: 'low' | 'medium' | 'high' | 'ultra') => (
    <label className="block text-sm">
      <span className="mb-1 block font-medium text-ink-700">{level[0].toUpperCase() + level.slice(1)} effort</span>
      <select
        value={config?.effort_profiles?.[level] ?? ''}
        onChange={(e) => config && setConfig({
          ...config,
          effort_profiles: { ...config.effort_profiles, [level]: e.target.value || null },
        })}
        className={inputCls}
      >
        <option value="">Use global profile</option>
        <option value="balanced">Balanced</option>
        <option value="fast">Fast</option>
        <option value="reasoning">Reasoning</option>
      </select>
    </label>
  )

  const save = async () => {
    if (!config) return
    setSaving(true)
    try {
      setConfig(await adminApi.setAutoConfig(config))
      toast.success('Auto routing settings saved')
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  if (error) return <div className="text-sm text-red-500">{error}</div>
  if (!config) return <div className="text-sm text-ink-400">Loading…</div>

  return (
    <div className="space-y-6">
      <p className="text-sm text-ink-500">
        Auto mode is a deterministic server-side router: it scores every model the
        user is granted and enabled for, then picks the best one. Nothing here calls
        a model. Eligibility (granted + enabled + provider configured) is always
        enforced regardless of these weights.
      </p>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink-900">Approved Auto models</h3>
        <p className="text-[12px] text-ink-400">
          Pick a model from the catalog to add it to Auto's candidate list. The list
          order IS the pick priority: the first entry is Auto's first choice, the next
          one is used when the first is unavailable (failover), and so on. Use the
          arrows to rearrange. An empty list means Auto may use any model the account
          is granted.
        </p>

        {approved.length > 0 && (
          <div className="rounded-lg border border-surface-2">
            {approved.map((id, idx) => {
              const m = models.find((x) => x.id === id)
              if (!m) return null
              return (
                <div
                  key={id}
                  className="flex items-center gap-2 border-b border-surface-2 px-3 py-2 text-sm last:border-0"
                >
                  <span className="w-6 shrink-0 text-center text-[11px] tabular-nums text-ink-400">{idx + 1}</span>
                  <span className="min-w-0 flex-1 truncate text-ink-700">{m.display_name}</span>
                  <span className="text-[10px] text-ink-400 font-mono">{m.provider}/{m.model_identifier}</span>
                  {!m.enabled && <span className="text-[11px] text-ink-400">disabled</span>}
                  <button
                    onClick={() => moveApproved(idx, -1)}
                    disabled={idx === 0 || approvedSaving}
                    className="rounded p-1 text-ink-400 hover:bg-surface-3 hover:text-ink-700 disabled:opacity-30"
                    title="Move up (higher priority)"
                    aria-label={`Raise priority of ${m.display_name}`}
                  >
                    ↑
                  </button>
                  <button
                    onClick={() => moveApproved(idx, 1)}
                    disabled={idx === approved.length - 1 || approvedSaving}
                    className="rounded p-1 text-ink-400 hover:bg-surface-3 hover:text-ink-700 disabled:opacity-30"
                    title="Move down (lower priority)"
                    aria-label={`Lower priority of ${m.display_name}`}
                  >
                    ↓
                  </button>
                  <button
                    onClick={() => removeApproved(id)}
                    disabled={approvedSaving}
                    className="rounded p-1 text-ink-400 hover:bg-red-500/10 hover:text-red-500 disabled:opacity-30"
                    title="Remove from Auto"
                    aria-label={`Remove ${m.display_name} from Auto`}
                  >
                    ×
                  </button>
                </div>
              )
            })}
          </div>
        )}

        <div className="max-h-64 overflow-y-auto rounded-lg border border-surface-2">
          {models.length === 0 ? (
            <div className="px-3 py-3 text-sm text-ink-400">No models in the catalog.</div>
          ) : (
            models
              .filter((m) => !approved.includes(m.id))
              .map((m) => (
                <button
                  key={m.id}
                  onClick={() => addApproved(m.id)}
                  disabled={approvedSaving}
                  className="flex w-full cursor-pointer items-center gap-2 border-b border-surface-2 px-3 py-2 text-left text-sm last:border-0 hover:bg-surface-2 disabled:opacity-50"
                >
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-brand-400 text-[10px] font-bold text-brand-600">
                    +
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ink-700">{m.display_name}</span>
                  <span className="text-[10px] text-ink-400 font-mono">{m.provider}/{m.model_identifier}</span>
                  {!m.enabled && <span className="text-[11px] text-ink-400">disabled</span>}
                </button>
              ))
          )}
        </div>
        <button
          onClick={() => void saveApproved()}
          disabled={approvedSaving}
          className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50"
        >
          {approvedSaving ? 'Saving…' : 'Save Auto model list'}
        </button>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink-900">Global profile</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-ink-700">Effort profile</span>
            <select
              value={config.effort_profile}
              onChange={(e) => setConfig({ ...config, effort_profile: e.target.value as AutoRouterConfig['effort_profile'] })}
              className={inputCls}
            >
              <option value="balanced">Balanced</option>
              <option value="fast">Fast</option>
              <option value="reasoning">Reasoning</option>
            </select>
          </label>
          {num('candidate_count', 'Candidate count', 'How many ranked models to consider for failover.')}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink-900">Per-effort overrides</h3>
        <p className="text-[12px] text-ink-400">
          An override replaces the global profile for that effort level only.
        </p>
        <div className="grid gap-4 sm:grid-cols-4">
          {profileSelect('low')}
          {profileSelect('medium')}
          {profileSelect('high')}
          {profileSelect('ultra')}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink-900">Scoring weights</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          {num('vision_bonus', 'Vision bonus', 'Added when the turn has images and the model accepts them.')}
          {num('vision_capable_bonus', 'Vision-capable bonus', 'Soft preference for multimodal models even without images.')}
          {num('tool_supported_bonus', 'Tool-support bonus')}
          {num('tool_missing_penalty', 'Missing-tool penalty', 'Subtracted on high/ultra effort for tool-less models.')}
          {num('fast_bonus', 'Fast-model bonus')}
          {num('reasoning_bonus', 'Reasoning-model bonus')}
          {num('context_window_scale', 'Context-window scale', 'Multiplier on context_window/1024 for high effort.')}
          {num('context_window_cap', 'Context-window cap')}
          {num('long_context_bonus', 'Long-context bonus')}
          {num('long_context_threshold', 'Long-context threshold (tokens)')}
          {num('default_bonus', 'Default-model bonus')}
          {num('sort_order_scale', 'Sort-order scale')}
          {num('sort_order_cap', 'Sort-order cap')}
          {num('soft_sort_penalty', 'Soft sort penalty', 'Used when the sort tie-break is off.')}
          {num('max_candidates', 'Max candidates', '0 = no cap on the considered set.')}
          {num('recent_model_bonus', 'Recent-model bonus')}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink-900">Rules</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          {check('default_tiebreak', 'Default-model tie-break')}
          {check('sort_tiebreak', 'Sort-order tie-break')}
          {check('context_tiebreak', 'Context-window tie-break')}
          {check('order_tiebreak', 'Order tie-break')}
          {check('failover_enabled', 'Enable failover', 'Try the next candidate when the top one fails.')}
          {check('require_configured_provider', 'Require a configured provider')}
          {check('allow_text_fallback_for_images', 'Allow text fallback for image turns')}
          {check('prefer_recent_model', 'Prefer the recently used model')}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-ink-900">Context limits</h3>
        <p className="text-[12px] text-ink-400">
          Auto estimates the turn's input size and skips models whose context window
          cannot fit the prompt plus the output reserve. Models without a known window
          remain eligible; if none fit, Auto picks the largest available window.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          {check('enforce_context_limits', 'Enforce model context limits', 'Avoids sending a turn to a model whose context window is too small.')}
          {num('context_reserve_output', 'Output reserve (tokens)', 'Space kept for the model’s response when checking the context window.')}
        </div>
      </section>

      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink-700">Fallback model (provider/identifier)</span>
        <input
          value={config.fallback_model}
          onChange={(e) => setConfig({ ...config, fallback_model: e.target.value })}
          placeholder="provider/model"
          className={`${inputCls} font-mono`}
        />
      </label>

      <button onClick={() => void save()} disabled={saving} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50">
        {saving ? 'Saving…' : 'Save Auto settings'}
      </button>
    </div>
  )
}
