// Only account totals and active grants belong here. Model identifiers stay private.
import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { formatCredits, formatDateTime, usageApi, type ActiveGrant, type MyUsage } from '../lib/api'
import { errorMessage } from '../lib/mutation'

export function UsageSection() {
  const [usage, setUsage] = useState<MyUsage | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let active = true
    let timer: number | undefined
    usageApi.mine().then((data) => {
      if (!active) return
      setUsage(data)
      setErr(null)
      // Update when a charge falls out of the window, a grant expires or a job finishes.
      const { five_hour, images, period_reset_at } = data.summary
      const now = Date.now()
      const deadlines = [period_reset_at, five_hour.next_release_at, ...data.grants.map(g => g.expires_at)]
      const delays = deadlines.flatMap(t => t && t * 1000 > now ? [t * 1000 - now + 1000] : [])
      if (five_hour.reserved || images.reserved) delays.push(15_000)
      if (delays.length) timer = window.setTimeout(() => setRevision(r => r + 1), Math.min(...delays, 604_800_000))
    }).catch(e => {
      if (active) setErr(errorMessage(e))
    })
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [revision])

  const refresh = () => setRevision(r => r + 1)
  if (!usage) return err ? (
    <div role="alert" className="text-xs text-red-600">
      {err} <button onClick={refresh} className="underline">Try again</button>
    </div>
  ) : <div role="status" className="text-xs text-ink-400">Loading usage…</div>

  const { summary: s, grants } = usage
  const { five_hour: rolling, images, guest, weekly_issued: issued } = s
  const otherGrants = grants.filter(g => g.source !== 'weekly_allowance')
  const reset = formatDateTime(s.period_reset_at)
  const renews = s.allowance_enabled && s.weekly_allowance > 0

  return (
    <div className="space-y-5 text-xs text-ink-500 tabular-nums">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-xs font-medium">{guest ? 'Guest credits available' : 'Chat credits available now'}</h4>
          <div className="mt-0.5 text-2xl font-semibold tracking-tight text-ink-900">
            {s.unlimited ? 'Unlimited' : formatCredits(s.credits_remaining)}
          </div>
          {guest && <p className="mt-1">Guest credits are a one-time trial.</p>}
          {!s.unlimited && s.available > s.credits_remaining && (
            <p className="mt-1">{formatCredits(s.available)} total credits, subject to the 5-hour limit.</p>
          )}
          {!s.unlimited && s.reserved > 0 && <p className="mt-1">{formatCredits(s.reserved)} credits held for active requests.</p>}
        </div>
        <button onClick={refresh} aria-label="Refresh usage" title="Refresh usage" className="rounded-lg p-2 hover:bg-surface-2 hover:text-ink-900">
          <RefreshCw size={15} />
        </button>
      </div>
      {err && <p role="alert" className="text-red-600">Refresh failed. {err}</p>}

      {!guest && !s.unlimited && (
        <div className="space-y-4">
          {rolling.limit > 0 && (
            <BalanceMeter label="Rolling 5-hour credits" remaining={rolling.remaining} limit={rolling.limit} threshold={s.warning_threshold_pct}>
              {rolling.next_release_at
                ? `Credits start returning ${formatDateTime(rolling.next_release_at)}.`
                : 'Each credit becomes available again five hours after use.'}
            </BalanceMeter>
          )}
          {issued > 0 ? (
            <BalanceMeter label="Weekly chat credits" remaining={s.weekly_remaining} limit={issued} threshold={s.warning_threshold_pct}>
              {renews ? `Resets ${reset}.` : `Expires ${reset}.`}
              {renews && issued !== s.weekly_allowance && ` Next allowance is ${formatCredits(s.weekly_allowance)} credits.`}
            </BalanceMeter>
          ) : (
            <p>{renews ? `Weekly credits start ${reset}.` : 'No recurring chat allowance.'}</p>
          )}
        </div>
      )}

      {!guest && (
        <div className="border-t border-surface-3 pt-4">
          {images.limit > 0 ? (
            <BalanceMeter label="Weekly images" remaining={images.remaining} limit={images.limit} threshold={s.warning_threshold_pct} images>
              Generations, edits and variations share this balance. Each returned image counts once.
              {images.reserved > 0 && ` ${images.reserved} pending.`} Resets {reset}.
            </BalanceMeter>
          ) : <p>Image generation and editing are disabled for this account.</p>}
        </div>
      )}

      {!guest && !s.unlimited && otherGrants.length > 0 && (
        <div className="space-y-2 border-t border-surface-3 pt-4">
          <h4 className="font-medium text-ink-800">Other chat credits</h4>
          {otherGrants.map(g => (
            <div key={g.id} className="flex flex-wrap justify-between gap-x-3 gap-y-1">
              <span className="min-w-0 wrap-anywhere">{grantLabel(g)}</span>
              <span>{formatCredits(g.remaining)} credits{g.expires_at ? ` · expires ${formatDateTime(g.expires_at)}` : ' · no expiry'}</span>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-1 border-t border-surface-3 pt-3">
        <span>Tokens this week</span>
        <span>{s.input_tokens.toLocaleString()} in · {s.output_tokens.toLocaleString()} out</span>
      </div>
    </div>
  )
}

function grantLabel(grant: ActiveGrant) {
  if (grant.source === 'monthly_allowance') return 'Previous allowance'
  if (grant.source === 'guest_trial') return 'Guest credits'
  return grant.note || grant.source.replace(/_/g, ' ')
}

function BalanceMeter({ label, remaining, limit, threshold, images, children }: {
  label: string
  remaining: number
  limit: number
  threshold: number
  images?: boolean
  children: React.ReactNode
}) {
  const format = images ? (n: number) => n.toLocaleString() : formatCredits
  const value = Math.max(0, Math.min(limit, remaining))
  const pct = value * 100 / limit
  const low = 100 - pct >= threshold && value < limit
  const caption = `${format(value)} of ${format(limit)} left`
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="text-sm font-medium text-ink-900">{label}</h4>
        <span className={low ? 'font-medium text-amber-700' : 'text-ink-700'}>{caption}</span>
      </div>
      <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={value} aria-valuetext={caption}
        className="my-2 h-1.5 overflow-hidden rounded-full bg-surface-3">
        <div className={`h-full rounded-full ${low ? 'bg-amber-500' : images ? 'bg-teal-500' : 'bg-brand-500'}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="leading-relaxed">{children}</p>
    </div>
  )
}
