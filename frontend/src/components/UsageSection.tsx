// Account → Usage: the signed-in user's credit balance, allowance, and totals.
//
// Amounts arrive as micro-credits and are shown as credits. Usage is labeled
// `provider` or `estimated` so an estimate is never presented as exact.
// Per-model breakdowns are deliberately NOT shown: the underlying records carry
// internal model identifiers and provider ids, which must never reach the
// frontend. The backend keeps per-model attribution for admin auditing only.
import { useEffect, useState } from 'react'
import { formatCredits, formatDateTime, usageApi, type MyUsage } from '../lib/api'
import { errorMessage } from '../lib/mutation'

export function UsageSection() {
  const [usage, setUsage] = useState<MyUsage | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    usageApi
      .mine()
      .then(setUsage)
      .catch((e) => setErr(errorMessage(e)))
  }, [])

  if (err) return <div className="text-xs text-red-600 dark:text-red-400">{err}</div>
  if (!usage) return <div className="text-xs text-ink-400">Loading usage…</div>

  const s = usage.summary
  const hasAllowance = s.allowance_enabled && s.monthly_allowance > 0
  const pct = Math.max(0, Math.min(100, s.allowance_consumed_pct))
  const nearLimit = hasAllowance && pct >= s.warning_threshold_pct

  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between">
        <div>
          <div className="text-lg font-semibold text-ink-900">
            {formatCredits(s.available)} credits
          </div>
          <div className="text-[11px] text-ink-400">available now</div>
        </div>
        <div className="text-right text-[11px] text-ink-400">
          {hasAllowance ? (
            <>
              <div>
                {formatCredits(s.credits_used)} used of {formatCredits(s.monthly_allowance)}
              </div>
              <div>resets {formatDateTime(s.period_reset_at)}</div>
            </>
          ) : (
            <div>No monthly allowance configured</div>
          )}
        </div>
      </div>

      {hasAllowance && (
        <div>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
            <div
              className={`h-full rounded-full ${nearLimit ? 'bg-amber-500' : 'bg-brand-500'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-ink-400">
            <span>{pct}% of allowance used</span>
            <span>{formatCredits(s.credits_remaining)} remaining</span>
          </div>
        </div>
      )}

      {nearLimit && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
          You have used {pct}% of your monthly allowance. New generations stop when credits run
          out.
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 text-[11px] text-ink-500">
        <div className="rounded-lg border border-surface-2 px-2 py-1.5">
          <div className="text-ink-400">Input tokens</div>
          <div className="text-sm text-ink-900">{s.input_tokens.toLocaleString()}</div>
        </div>
        <div className="rounded-lg border border-surface-2 px-2 py-1.5">
          <div className="text-ink-400">Output tokens</div>
          <div className="text-sm text-ink-900">{s.output_tokens.toLocaleString()}</div>
        </div>
      </div>

      {usage.grants.length > 0 && (
        <div>
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-ink-400">
            Active grants
          </div>
          <div className="space-y-1">
            {usage.grants.map((g) => (
              <div key={g.id} className="flex justify-between text-[11px]">
                <span className="text-ink-600">
                  {g.source.replace(/_/g, ' ')}
                  {g.note ? ` · ${g.note}` : ''}
                </span>
                <span className="text-ink-500">
                  {formatCredits(g.remaining)} credits
                  {g.expires_at ? ` · expires ${formatDateTime(g.expires_at)}` : ' · no expiry'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
