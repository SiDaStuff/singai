// Admin → Usage: credit configuration, account initialization, model rates,
// per-account balances, grants, usage records, ledger, and overage visibility.
//
// Chat amounts are micro-credits (1 credit = 1,000,000). Image counts are whole numbers.
import { useEffect, useState } from 'react'
import { Search } from 'lucide-react'
import {
  creditAdminApi,
  formatCredits,
  formatDateTime,
  MICRO_CREDITS_PER_CREDIT,
  type AdminBalance,
  type AdminUserRow,
  type CreditConfig,
  type CreditInitPreview,
  type LedgerEntry,
  type ModelRate,
  type OverageRow,
  type UsageRecord,
} from '../lib/api'
import { adminApi } from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'

const inputCls =
  'w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400'

/** Credits (decimal) → micro-credits, rounded to an integer. */
function toMicro(credits: string): number {
  const n = Number(credits)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.round(n * MICRO_CREDITS_PER_CREDIT)
}

export function UsageTab() {
  const [config, setConfig] = useState<CreditConfig | null>(null)
  const [preview, setPreview] = useState<CreditInitPreview | null>(null)
  const [rates, setRates] = useState<ModelRate[]>([])
  const [overages, setOverages] = useState<OverageRow[]>([])
  const [users, setUsers] = useState<AdminUserRow[]>([])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const [balance, setBalance] = useState<AdminBalance | null>(null)
  const [records, setRecords] = useState<UsageRecord[]>([])
  const [ledger, setLedger] = useState<LedgerEntry[]>([])
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()
  const confirm = useConfirm()

  const refresh = () => {
    creditAdminApi.config().then(setConfig).catch((e) => setErr(errorMessage(e)))
    creditAdminApi.initPreview().then(setPreview).catch(() => undefined)
    creditAdminApi.rates().then(setRates).catch(() => undefined)
    creditAdminApi.overages().then(setOverages).catch(() => undefined)
    adminApi.users().then(setUsers).catch(() => undefined)
  }
  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [accountRevision, setAccountRevision] = useState(0)
  const refreshAccount = () => setAccountRevision(n => n + 1)
  useEffect(() => {
    if (selected == null) return
    // Ignore older replies when switching users so controls always target the displayed account.
    let active = true
    Promise.all([
      creditAdminApi.balance(selected),
      creditAdminApi.usage(selected).catch(() => []),
      creditAdminApi.ledger(selected).catch(() => []),
    ]).then(([summary, usage, history]) => {
      if (!active) return
      setBalance(summary)
      setRecords(usage)
      setLedger(history)
    }).catch(e => {
      if (active) setErr(errorMessage(e))
    })
    return () => { active = false }
  }, [selected, accountRevision, config])

  const q = query.trim().toLowerCase()
  const filteredUsers = q
    ? users.filter((u) =>
        [u.name, u.username, u.email].some((v) => (v ?? '').toLowerCase().includes(q)),
      )
    : users

  const runInit = async () => {
    if (!preview) return
    const ok = await confirm(
      `Initialize ${preview.accounts} account(s) for ${preview.period_key}? Each receives ${formatCredits(preview.amount_per_account)} credits. Accounts already initialized this period are skipped.`,
      { title: 'Initialize accounts', confirmText: 'Initialize' },
    )
    if (!ok) return
    try {
      const r = await creditAdminApi.runInit()
      toast.success(`Initialized ${r.accounts_initialized} account(s)`)
      refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  return (
    <div className="space-y-6">
      {err && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">
          {err}
        </div>
      )}

      <ConfigSection config={config} onSaved={refresh} />
      <InitSection preview={preview} onRun={() => void runInit()} />
      <RatesSection rates={rates} onSaved={refresh} />
      <OveragesSection overages={overages} />

      <section className="rounded-xl border border-surface-2 bg-surface-1 p-4">
        <h3 className="mb-3 text-sm font-semibold text-ink-900">Accounts</h3>
        <div className="flex items-center gap-2 rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5">
          <Search size={14} className="shrink-0 text-ink-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by name, username or email"
            className="w-full bg-transparent text-sm text-ink-900 outline-none placeholder:text-ink-400"
          />
        </div>
        <div className="mt-2 max-h-64 overflow-y-auto rounded-lg border border-surface-2">
          {filteredUsers.length === 0 ? (
            <div className="px-3 py-3 text-sm text-ink-400">
              {users.length === 0 ? 'No accounts.' : 'No matches.'}
            </div>
          ) : (
            filteredUsers.map((u) => (
              <button
                key={u.id}
                onClick={() => { setErr(null); setSelected(u.id); refreshAccount() }}
                className={`flex w-full items-center justify-between gap-3 border-b border-surface-2 px-3 py-2 text-left text-sm last:border-0 ${
                  selected === u.id ? 'bg-brand-500/10 text-brand-600' : 'text-ink-700 hover:bg-surface-2'
                }`}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">{u.name || u.username || u.email}</span>
                  <span className="block truncate text-[11px] text-ink-400">{u.email}</span>
                </span>
                <span className="shrink-0 text-[11px] text-ink-400">{u.role}</span>
              </button>
            ))
          )}
        </div>
        {selected != null && balance?.user_id === selected && (
          <AccountPanel
            key={selected}
            userId={selected}
            balance={balance}
            records={records}
            ledger={ledger}
            onChanged={refreshAccount}
          />
        )}
      </section>
    </div>
  )
}

// Native numeric validation enforces whole images and up to six decimal places for chat.
function LimitInput({ name, label, value, credits = false, inherit = false, max }: {
  name: string
  label: string
  value: number | null
  credits?: boolean
  inherit?: boolean
  max?: number
}) {
  const scale = credits ? MICRO_CREDITS_PER_CREDIT : 1
  return (
    <label className="block text-sm">
      <span className="mb-1 block font-medium text-ink-700">{label}</span>
      <input
        type="number" name={name} min={0} step={1 / scale} max={max ?? Math.floor(Number.MAX_SAFE_INTEGER / scale)}
        required={!inherit} placeholder={inherit ? 'Use default' : undefined}
        defaultValue={value == null ? '' : value / scale} className={inputCls}
      />
    </label>
  )
}

function ConfigSection({ config, onSaved }: { config: CreditConfig | null; onSaved: () => void }) {
  const [busy, setBusy] = useState(false)
  const toast = useToast()

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    try {
      await creditAdminApi.setConfig({
        default_weekly_allowance: toMicro(String(data.get('weekly'))),
        default_five_hour_allowance: toMicro(String(data.get('rolling'))),
        default_weekly_images: Number(data.get('images')),
        warning_threshold_pct: Number(data.get('threshold')),
      })
      toast.success('Credit settings saved')
      onSaved()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-xl border border-surface-2 bg-surface-1 p-4">
      <h3 className="mb-1 text-sm font-semibold text-ink-900">Credit defaults</h3>
      <p className="mb-4 text-xs leading-relaxed text-ink-500">
        Weekly balances reset Monday at 00:00 UTC. Changes to weekly chat credits apply at the next grant.
        The 5-hour limit and weekly image limit apply immediately.
      </p>
      {config ? (
        <form key={JSON.stringify(config)} onSubmit={save}>
          <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
            <LimitInput label="Weekly chat credits" name="weekly" value={config.default_weekly_allowance} credits />
            <LimitInput label="Rolling 5-hour credits" name="rolling" value={config.default_five_hour_allowance} credits />
            <LimitInput label="Weekly images" name="images" value={config.default_weekly_images} />
            <LimitInput label="Warning threshold (%)" name="threshold" value={config.warning_threshold_pct} max={100} />
          </fieldset>
          <p className="mt-3 text-xs leading-relaxed text-ink-500">
            Set the 5-hour limit to 0 for automatic sizing. It uses 20% of weekly credits, with a minimum of 5 up to the weekly total.
            Setting weekly images to 0 disables generation, edits and variations.
          </p>
          <button type="submit" disabled={busy} className="mt-3 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50">
            {busy ? 'Saving…' : 'Save settings'}
          </button>
        </form>
      ) : <p className="text-sm text-ink-400">Loading settings…</p>}
    </section>
  )
}

function InitSection({ preview, onRun }: { preview: CreditInitPreview | null; onRun: () => void }) {
  return (
    <section className="rounded-xl border border-surface-2 bg-surface-1 p-4">
      <h3 className="mb-1 text-sm font-semibold text-ink-900">Grant this week’s credits now</h3>
      <p className="mb-3 text-xs text-ink-500">
        Accounts receive weekly credits automatically on first use. You can issue the default allowance early to eligible accounts that have yet to receive it.
      </p>
      {preview ? (
        <div className="flex flex-wrap items-center gap-3 text-sm text-ink-700">
          <span>
            Period <span className="font-mono">{preview.period_key}</span>
          </span>
          <span>
            Accounts pending: <span className="font-semibold">{preview.accounts}</span>
          </span>
          <span>
            Per account: <span className="font-semibold">{formatCredits(preview.amount_per_account)}</span> credits
          </span>
          <button
            onClick={onRun}
            disabled={preview.accounts === 0 || preview.amount_per_account === 0}
            className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50"
          >
            Initialize
          </button>
        </div>
      ) : (
        <div className="text-sm text-ink-400">Loading…</div>
      )}
    </section>
  )
}

function RatesSection({ rates, onSaved }: { rates: ModelRate[]; onSaved: () => void }) {
  const [modelKey, setModelKey] = useState('')
  const [input, setInput] = useState('')
  const [output, setOutput] = useState('')
  const [cached, setCached] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()

  const publish = async () => {
    setBusy(true)
    try {
      await creditAdminApi.publishRate({
        model_key: modelKey.trim(),
        input_credits_per_1k: toMicro(input),
        output_credits_per_1k: toMicro(output),
        cached_input_credits_per_1k: toMicro(cached),
      })
      toast.success('New rate version published')
      setModelKey('')
      setInput('')
      setOutput('')
      setCached('')
      onSaved()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-xl border border-surface-2 bg-surface-1 p-4">
      <h3 className="mb-1 text-sm font-semibold text-ink-900">Model rates</h3>
      <p className="mb-3 text-xs text-ink-400">
        Rates are credits per 1,000 tokens. Publishing creates a new version; historical charges keep
        the rate they were priced with.
      </p>
      <div className="overflow-hidden rounded-lg border border-surface-2">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-surface-2 bg-surface-0 text-xs uppercase tracking-wide text-ink-400">
            <tr>
              <th className="px-3 py-2">Model</th>
              <th className="px-3 py-2">Version</th>
              <th className="px-3 py-2">Input / 1k</th>
              <th className="px-3 py-2">Output / 1k</th>
              <th className="px-3 py-2">Cached / 1k</th>
            </tr>
          </thead>
          <tbody>
            {rates.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-3 text-sm text-ink-400">
                  No rates configured.
                </td>
              </tr>
            ) : (
              rates.map((r) => (
                <tr key={r.model_key} className="border-b border-surface-2 last:border-0">
                  <td className="px-3 py-2 font-mono text-xs text-ink-700">{r.model_key}</td>
                  <td className="px-3 py-2 text-xs text-ink-500">v{r.rate_version}</td>
                  <td className="px-3 py-2 text-xs">{formatCredits(r.input_credits_per_1k)}</td>
                  <td className="px-3 py-2 text-xs">{formatCredits(r.output_credits_per_1k)}</td>
                  <td className="px-3 py-2 text-xs">{formatCredits(r.cached_input_credits_per_1k)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-4">
        <input value={modelKey} onChange={(e) => setModelKey(e.target.value)} placeholder="provider/model" className={`${inputCls} font-mono`} />
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="input / 1k" className={inputCls} />
        <input value={output} onChange={(e) => setOutput(e.target.value)} placeholder="output / 1k" className={inputCls} />
        <input value={cached} onChange={(e) => setCached(e.target.value)} placeholder="cached / 1k" className={inputCls} />
      </div>
      <button
        onClick={() => void publish()}
        disabled={busy || !modelKey.trim()}
        className="mt-3 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50"
      >
        {busy ? 'Publishing…' : 'Publish rate version'}
      </button>
    </section>
  )
}

function OveragesSection({ overages }: { overages: OverageRow[] }) {
  return (
    <section className="rounded-xl border border-surface-2 bg-surface-1 p-4">
      <h3 className="mb-1 text-sm font-semibold text-ink-900">Uncollected overage</h3>
      <p className="mb-3 text-xs text-ink-400">
        Usage that exceeded both the reservation and the remaining balance. Balances never go
        negative; these discrepancies are recorded here for review.
      </p>
      {overages.length === 0 ? (
        <div className="text-sm text-ink-400">No uncollected overage.</div>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-ink-400">
            <tr>
              <th className="px-2 py-1">User</th>
              <th className="px-2 py-1">Request</th>
              <th className="px-2 py-1">Uncollected</th>
              <th className="px-2 py-1">When</th>
            </tr>
          </thead>
          <tbody>
            {overages.map((o) => (
              <tr key={o.id} className="border-t border-surface-2">
                <td className="px-2 py-1 text-xs">{o.user_id}</td>
                <td className="px-2 py-1 font-mono text-[11px] text-ink-500">{o.request_id.slice(0, 8)}</td>
                <td className="px-2 py-1 text-xs text-red-600">{formatCredits(o.amount)}</td>
                <td className="px-2 py-1 text-xs text-ink-400">{formatDateTime(o.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function AccountPanel({
  userId,
  balance,
  records,
  ledger,
  onChanged,
}: {
  userId: number
  balance: AdminBalance
  records: UsageRecord[]
  ledger: LedgerEntry[]
  onChanged: () => void
}) {
  const [grant, setGrant] = useState('')
  const [expires, setExpires] = useState('')
  const [adjust, setAdjust] = useState('')
  const toast = useToast()

  const doGrant = async () => {
    try {
      const exp = expires.trim() ? Math.floor(new Date(expires).getTime() / 1000) : null
      await creditAdminApi.grant(userId, toMicro(grant), exp)
      toast.success('Credit granted')
      setGrant('')
      setExpires('')
      onChanged()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  const doAdjust = async () => {
    try {
      const n = Number(adjust)
      if (!Number.isFinite(n) || n === 0) return
      await creditAdminApi.adjust(userId, Math.round(n * MICRO_CREDITS_PER_CREDIT))
      toast.success('Balance adjusted')
      setAdjust('')
      onChanged()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  const [saving, setSaving] = useState(false)
  const doAllowance = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const amount = (key: string) => data.get(key) ? toMicro(String(data.get(key))) : null
    setSaving(true)
    try {
      await creditAdminApi.setAllowance(userId, {
        weekly_amount: amount('weekly'),
        five_hour_amount: amount('rolling'),
        weekly_images: data.get('images') ? Number(data.get('images')) : null,
        enabled: data.has('enabled'),
      })
      toast.success('Account limits saved')
      onChanged()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const { five_hour: rolling, images, unlimited } = balance
  return (
    <div className="mt-4 space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Available now" value={unlimited ? 'Unlimited' : formatCredits(balance.credits_remaining)} />
        <Stat label="Total chat credits" value={formatCredits(balance.available)} />
        <Stat label="5-hour credits left" value={unlimited || !rolling.limit ? 'No cap' : `${formatCredits(rolling.remaining)} / ${formatCredits(rolling.limit)}`} />
        <Stat label="Weekly images left" value={`${images.remaining} / ${images.limit}`} />
        <Stat label="Weekly credits left" value={`${formatCredits(balance.weekly_remaining)} / ${formatCredits(balance.weekly_issued)}`} />
        <Stat label="Chat credits held" value={formatCredits(balance.reserved)} />
        <Stat label="Used this week" value={`${formatCredits(balance.credits_used)} credits`} />
        <Stat label="Tokens in / out" value={`${balance.input_tokens} / ${balance.output_tokens}`} />
      </div>

      {balance.guest ? <p className="text-xs text-ink-500">Guest trials have no recurring allowances.</p> : (
        <form onSubmit={doAllowance} className="space-y-3 border-y border-surface-3 py-4">
          <h4 className="text-sm font-semibold text-ink-900">Account limits</h4>
          <p className="text-xs leading-relaxed text-ink-500">
            Leave a field blank to use the default. Zero disables a weekly balance or selects automatic sizing for the 5-hour limit.
            Weekly chat changes apply at the next grant. Credits already issued keep their expiry date.
          </p>
          <fieldset disabled={saving} className="grid gap-3 sm:grid-cols-3">
            <LimitInput label="Weekly chat override" name="weekly" value={balance.weekly_override} credits inherit />
            <LimitInput label="5-hour override" name="rolling" value={balance.five_hour_override} credits inherit />
            <LimitInput label="Weekly image override" name="images" value={balance.weekly_images_override} inherit />
          </fieldset>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-sm text-ink-700">
              <input type="checkbox" name="enabled" defaultChecked={balance.allowance_enabled} disabled={saving} className="accent-brand-600" />
              Enable weekly chat grants
            </label>
            <button type="submit" disabled={saving} className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save account limits'}
            </button>
          </div>
        </form>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block text-xs">
          <span className="mb-1 block text-ink-500">Grant (credits)</span>
          <input value={grant} onChange={(e) => setGrant(e.target.value)} className={inputCls} />
        </label>
        <label className="block text-xs">
          <span className="mb-1 block text-ink-500">Expires (optional)</span>
          <input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className={inputCls} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={() => void doGrant()} disabled={!grant.trim()} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50">
          Grant credit
        </button>
        <input value={adjust} onChange={(e) => setAdjust(e.target.value)} placeholder="Adjustment (+/- credits)" className={`${inputCls} max-w-[14rem]`} />
        <button onClick={() => void doAdjust()} disabled={!adjust.trim()} className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2 disabled:opacity-50">
          Apply adjustment
        </button>
      </div>

      <div>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-400">Recent inference records</h4>
        <div className="max-h-64 overflow-y-auto rounded-lg border border-surface-2">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-surface-0 text-[11px] uppercase tracking-wide text-ink-400">
              <tr>
                <th className="px-2 py-1">Model</th>
                <th className="px-2 py-1">Pass</th>
                <th className="px-2 py-1">In</th>
                <th className="px-2 py-1">Out</th>
                <th className="px-2 py-1">Credits</th>
                <th className="px-2 py-1">Source</th>
              </tr>
            </thead>
            <tbody>
              {records.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-2 py-2 text-ink-400">No records.</td>
                </tr>
              ) : (
                records.map((r) => (
                  <tr key={r.id} className="border-t border-surface-2">
                    <td className="px-2 py-1 text-[11px]">{r.model_identifier}</td>
                    <td className="px-2 py-1">{r.pass_kind}</td>
                    <td className="px-2 py-1">{r.input_tokens}</td>
                    <td className="px-2 py-1">{r.output_tokens}</td>
                    <td className="px-2 py-1">{formatCredits(r.weighted_credits)}</td>
                    <td className={`px-2 py-1 ${r.usage_source === 'estimated' ? 'text-amber-600' : 'text-emerald-600'}`}>
                      {r.usage_source}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-400">Credit ledger</h4>
        <div className="max-h-48 overflow-y-auto rounded-lg border border-surface-2">
          <table className="w-full text-left text-xs">
            <tbody>
              {ledger.length === 0 ? (
                <tr>
                  <td className="px-2 py-2 text-ink-400">No ledger entries.</td>
                </tr>
              ) : (
                ledger.map((e) => (
                  <tr key={e.id} className="border-t border-surface-2">
                    <td className="px-2 py-1">{e.entry_type}</td>
                    <td className={`px-2 py-1 ${e.amount < 0 ? 'text-red-600' : 'text-emerald-600'}`}>
                      {e.amount > 0 ? '+' : ''}{formatCredits(e.amount)}
                    </td>
                    <td className="px-2 py-1 text-ink-400">{formatDateTime(e.created_at)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-surface-2 bg-surface-0 px-3 py-2">
      <div className="text-[11px] uppercase tracking-wide text-ink-400">{label}</div>
      <div className="mt-0.5 text-sm font-medium text-ink-900">{value}</div>
    </div>
  )
}
