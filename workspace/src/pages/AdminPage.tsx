import { AppLink } from '../components/AppLink'
import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, Search, Shield } from 'lucide-react'
import {
  adminApi,
  supportApi,
  feedbackApi,
  formatDateTime,
  formatRelativeTime,
  type AdminEndpoint,
  type AdminGuestStats,
  type AdminLimits,
  type AdminModel,
  type AdminStats,
  type AdminTool,
  type AdminUserRow,
  type AuditRow,
  type FeedbackSummary,
  type LimitPatch,
  type SupportMessage,
} from '../lib/api'
import { useAuth } from '../lib/auth'
import { ThemeToggle } from '../components/AuthShell'
import { SingAIMark } from '../components/SingAILogo'
import { EndpointsTab } from '../components/AdminEndpoints'
import { UsageTab } from '../components/AdminUsage'
import { AutoTab } from '../components/AdminAuto'
import { DownloadsAdmin } from '../components/AdminDownloads'
import { WebSearchSettings } from '../components/AdminWebSearch'
import { EmbeddingSettings } from '../components/EmbeddingSettings'
import { errorMessage, useMutation } from '../lib/mutation'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'

type Tab = 'overview' | 'users' | 'guests' | 'models' | 'endpoints' | 'usage' | 'tools' | 'auto' | 'audit' | 'support' | 'downloads'

export function AdminPage() {
  const { user } = useAuth()
  const [tab, setTab] = useState<Tab>('overview')

  if (!user || user.role !== 'admin') {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-surface-0 p-6 text-center">
        <Shield size={32} className="mb-3 text-ink-400" />
        <p className="text-ink-500">Admin access required.</p>
        <AppLink href="/" className="mt-3 text-sm text-brand-600 hover:underline">† Back to chat</AppLink>
      </div>
    )
  }

  return (
    <div className="min-h-full bg-surface-0">
      <header className="sticky top-0 z-10 border-b border-surface-2 bg-surface-0/90 px-6 py-3 pt-[max(var(--safe-top),0.75rem)] backdrop-blur">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <AppLink href="/" className="rounded-lg p-2 text-ink-500 hover:bg-surface-2">
              <ArrowLeft size={18} />
            </AppLink>
            <div className="flex items-center gap-2 text-lg font-semibold text-ink-900">
              <SingAIMark size={24} variant="idle" />
              <div className="flex flex-col leading-tight">
                <span>Admin</span>
                <span className="text-xs font-normal text-ink-400">Sing AI administration</span>
              </div>
            </div>
          </div>
          <ThemeToggle />
        </div>
        <nav className="mt-2 flex gap-1">
          {(
            [
              ['overview', 'Overview'],
              ['users', 'Users'],
              ['guests', 'Guests'],
              ['models', 'Models'],
              ['endpoints', 'Endpoints'],
              ['usage', 'Usage'],
              ['tools', 'Tools'],
              ['auto', 'Auto'],
              ['audit', 'Audit'],
              ['support', 'Support'],
              ['downloads', 'Downloads'],
            ] as [Tab, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
                tab === key ? 'bg-surface-2 text-ink-900' : 'text-ink-500 hover:bg-surface-2/60'
              }`}
            >
              {label}
            </button>
          ))}
        </nav>
      </header>
      <main className="mx-auto max-w-5xl px-6 py-6">
        {tab === 'overview' && <OverviewTab />}
        {tab === 'users' && <UsersTab />}
        {tab === 'guests' && <GuestsTab />}
        {tab === 'models' && <ModelsTab />}
        {tab === 'endpoints' && <EndpointsTab />}
        {tab === 'usage' && <UsageTab />}
        {tab === 'tools' && <ToolsTab />}
        {tab === 'auto' && <AutoTab />}
        {tab === 'audit' && <AuditTab />}
        {tab === 'support' && <SupportInbox />}
        {tab === 'downloads' && <DownloadsAdmin />}
      </main>
    </div>
  )
}

// ------------------------------------------------------------------ Overview
function OverviewTab() {
  const [stats, setStats] = useState<AdminStats | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    adminApi.stats().then(setStats).catch((e) => setError(e.message))
  }, [])

  if (error) return <div className="text-sm text-red-500">{error}</div>
  if (!stats) return <div className="text-sm text-ink-400">Loading…</div>

  const cards = [
    { label: 'Total users', value: stats.total_users },
    { label: 'Active (30d)', value: stats.active_users_30d },
    { label: 'Total requests', value: stats.total_requests },
    { label: 'Failed requests', value: stats.failed_requests },
  ]

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {cards.map((c) => (
          <div key={c.label} className="rounded-xl border border-surface-2 bg-surface-1 p-4">
            <div className="text-2xl font-semibold text-ink-900">{c.value}</div>
            <div className="mt-1 text-xs text-ink-400">{c.label}</div>
          </div>
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <BarList title="Requests per model" data={stats.requests_per_model} />
        <BarList title="Requests per provider" data={stats.requests_per_provider} />
      </div>
      <FeedbackSummaryCard />
      <div className="rounded-xl border border-surface-2 bg-surface-1 p-4">
        <div className="text-sm font-medium text-ink-900">Recent activity</div>
        <div className="mt-3 space-y-1.5">
          {stats.recent_activity.length === 0 ? (
            <div className="text-sm text-ink-400">No activity yet.</div>
          ) : (
            stats.recent_activity.map(([email, status, ts], i) => (
              <div key={i} className="flex items-center justify-between text-sm">
                <span className="truncate text-ink-700">{email}</span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="capitalize text-ink-400">{status}</span>
                  <span className="text-xs text-ink-400">{formatRelativeTime(ts)}</span>
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

function BarList({ title, data }: { title: string; data: [string, number][] }) {
  const max = Math.max(1, ...data.map(([, v]) => v))
  return (
    <div className="rounded-xl border border-surface-2 bg-surface-1 p-4">
      <div className="text-sm font-medium text-ink-900">{title}</div>
      <div className="mt-3 space-y-2">
        {data.length === 0 ? (
          <div className="text-sm text-ink-400">No data.</div>
        ) : (
          data.map(([k, v]) => (
            <div key={k}>
              <div className="flex justify-between text-xs text-ink-500">
                <span className="truncate pr-2">{k}</span>
                <span>{v}</span>
              </div>
              <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-surface-3">
                <div className="h-full rounded-full bg-brand-500" style={{ width: `${(v / max) * 100}%` }} />
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

function GuestsTab() {
  const [data, setData] = useState<AdminGuestStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const confirm = useConfirm()
  const toast = useToast()
  const refresh = () => adminApi.guestStats().then(setData).catch((e) => setError(errorMessage(e)))
  useEffect(() => { void refresh() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const removeGuest = async (id: number) => {
    const ok = await confirm(`Remove guest session ${id}? This deletes its server-side limits, credits, and session. Browser-local chats remain on that device.`, { title: 'Remove guest session', danger: true, confirmText: 'Remove guest' })
    if (!ok) return
    try { await adminApi.remove(id); toast.success('Guest session removed'); refresh() }
    catch (e) { toast.error(errorMessage(e)) }
  }

  if (error) return <div role="alert" className="text-sm text-red-500">{error}</div>
  if (!data) return <div role="status" className="text-sm text-ink-400">Loading guest stats…</div>
  const cards = [
    ['Guest accounts', data.total], ['Active sessions', data.active_sessions],
    ['Cleanup eligible', data.cleanup_eligible], ['Requests (24h)', data.requests_24h],
  ] as const
  return <div className="space-y-4">
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">{cards.map(([label, value]) => <div key={label} className="rounded-xl border border-surface-2 bg-surface-1 p-4"><div className="text-2xl font-semibold text-ink-900">{value}</div><div className="mt-1 text-xs text-ink-400">{label}</div></div>)}</div>
    <p className="text-xs text-ink-400">Guest identities are automatically removed after 30 days when their sessions have expired. Only usage counts are shown here.</p>
    <div className="overflow-x-auto rounded-xl border border-surface-2"><table className="w-full text-left text-sm"><thead className="border-b border-surface-2 bg-surface-1 text-xs uppercase tracking-wide text-ink-400"><tr><th className="px-3 py-2">Guest ID</th><th className="px-3 py-2">Session</th><th className="px-3 py-2">Created</th><th className="px-3 py-2">Requests (24h)</th><th className="px-3 py-2" /></tr></thead><tbody>{data.guests.map((guest) => <tr key={guest.id} className="border-b border-surface-2 last:border-0"><td className="px-3 py-2 font-mono text-xs text-ink-700">{guest.id}</td><td className="px-3 py-2">{guest.active ? 'Active' : 'Expired'}</td><td className="px-3 py-2 text-xs text-ink-400">{formatRelativeTime(guest.created_at)}</td><td className="px-3 py-2">{guest.requests_24h}</td><td className="px-3 py-2 text-right"><button onClick={() => void removeGuest(guest.id)} className="rounded-lg border border-red-500/30 px-2 py-1 text-xs text-red-500 hover:bg-red-500/10">Remove</button></td></tr>)}</tbody></table>{data.guests.length === 0 && <div className="p-4 text-sm text-ink-400">No guest accounts to display.</div>}</div>
  </div>
}

// --------------------------------------------------------------------- Users
function loadUsers(query: string): Promise<AdminUserRow[]> {
  return adminApi.users(query || undefined)
}

function UsersTab() {
  const [users, setUsers] = useState<AdminUserRow[]>([])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<AdminUserRow | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  const refresh = () => {
    loadUsers(query)
      .then(setUsers)
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)))
  }

  useEffect(refresh, [query]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 rounded-lg bg-surface-1 px-3 py-2 ring-1 ring-surface-3">
        <Search size={15} className="text-ink-400" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search users by email"
          className="w-full bg-transparent text-sm text-ink-900 outline-none"
        />
      </div>

      {selected ? (
        <UserDetail
          key={selected.id}
          user={selected}
          onBack={() => setSelected(null)}
          onChanged={refresh}
        />
      ) : loadError ? (
        <div className="text-sm text-red-500">{loadError}</div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-surface-2">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-surface-2 bg-surface-1 text-xs uppercase tracking-wide text-ink-400">
              <tr>
                <th className="px-3 py-2">Email</th>
                <th className="px-3 py-2">Username</th>
                <th className="px-3 py-2">Role</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Joined</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className="border-b border-surface-2 last:border-0 hover:bg-surface-1/50">
                  <td className="px-3 py-2 text-ink-900">{u.email}</td>
                  <td className="px-3 py-2 text-ink-700">{u.username || '—'}</td>
                  <td className="px-3 py-2 capitalize text-ink-700">{u.role}</td>
                  <td className="px-3 py-2">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      u.status === 'active' ? 'bg-green-500/15 text-green-600' : 'bg-red-500/15 text-red-500'
                    }`}>{u.status}</span>
                  </td>
                  <td className="px-3 py-2 text-xs text-ink-400">{formatRelativeTime(u.created_at)}</td>
                  <td className="px-3 py-2 text-right">
                    <button onClick={() => setSelected(u)} className="rounded-lg px-2 py-1 text-brand-600 hover:bg-brand-500/10">
                      Manage
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function UserDetail({
  user,
  onBack,
  onChanged,
}: {
  user: AdminUserRow
  onBack: () => void
  onChanged: () => void
}) {
  const toast = useToast()
  const confirm = useConfirm()
  const [models, setModels] = useState<AdminModel[]>([])
  const [allModels, setAllModels] = useState<AdminModel[]>([])
  const [limits, setLimits] = useState<AdminLimits | null>(null)
  const [loadErr, setLoadErr] = useState(false)

  const refreshModels = () => adminApi.userModels(user.id).then(setModels)

  useEffect(() => {
    let cancelled = false
    void Promise.all([adminApi.userModels(user.id), adminApi.models(), adminApi.getLimits(user.id)])
      .then(([um, am, lm]) => {
        if (cancelled) return
        setModels(um)
        setAllModels(am)
        setLimits(lm)
      })
      .catch(() => {
        if (!cancelled) setLoadErr(true)
      })
    return () => {
      cancelled = true
    }
  }, [user.id])

  // --- grant / revoke model ---
  const [runGrant, granting] = useMutation(
    (modelId: number) => adminApi.grantModel(user.id, modelId),
    { successMessage: 'Model granted', onSuccess: () => void refreshModels() },
  )
  const [runRevoke, revoking] = useMutation(
    (modelId: number) => adminApi.revokeModel(user.id, modelId),
    { successMessage: 'Model access revoked', onSuccess: () => void refreshModels() },
  )
  const [runRevokeAll, revokingAll] = useMutation(
    () => adminApi.revokeAllModels(user.id),
    { successMessage: 'All direct model access removed', onSuccess: () => { setModels([]); void refreshModels() } },
  )

  // --- role / status ---
  const [runRole, roleBusy] = useMutation(
    (role: string) => adminApi.setRole(user.id, role),
    { successMessage: 'Role updated', onSuccess: () => void onChanged() },
  )
  const [runSuspend, suspending] = useMutation(() => adminApi.suspend(user.id), {
    successMessage: 'Account suspended',
    onSuccess: () => void onChanged(),
  })
  const [runReactivate, reactivating] = useMutation(() => adminApi.reactivate(user.id), {
    successMessage: 'Account reactivated',
    onSuccess: () => void onChanged(),
  })
  const [runDelete, deleting] = useMutation(
    () => adminApi.remove(user.id),
    {
      successMessage: 'Account deleted',
      onSuccess: () => {
        onChanged()
        onBack()
      },
    },
  )

  // --- limits ---
  const [runLimits, limitsBusy] = useMutation(
    (p: LimitPatch) => adminApi.updateLimits(user.id, p),
    {
      successMessage: false,
      onSuccess: async () => {
        const lm = await adminApi.getLimits(user.id)
        setLimits(lm)
      },
    },
  )

  const patchLimits = (p: LimitPatch, msg: string) => {
    // useMutation suppresses its default toast here; show a specific one only
    // after the server confirms success.
    void runLimits(p).then((ok) => {
      if (ok) toast.success(msg)
    })
  }

  const availableModels = useMemo(
    () => allModels.filter((m) => !models.some((g) => g.id === m.id)),
    [allModels, models],
  )

  if (loadErr) {
    return (
      <div className="rounded-xl border border-surface-2 bg-surface-1 p-5">
        <button onClick={onBack} className="mb-3 text-sm text-ink-500 hover:text-ink-900">† Back to users</button>
        <div className="text-sm text-red-500">Unable to load user details.</div>
      </div>
    )
  }

  const anyBusy = granting || revoking || revokingAll || roleBusy || suspending || reactivating || deleting || limitsBusy

  return (
    <div className="rounded-xl border border-surface-2 bg-surface-1 p-5">
      <button onClick={onBack} className="mb-3 text-sm text-ink-500 hover:text-ink-900">† Back to users</button>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-base font-semibold text-ink-900">{user.email}</div>
            <div className="mt-0.5 text-xs text-ink-400">
              Joined {formatDateTime(user.created_at)} · Role <span className="capitalize">{user.role}</span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <select
              value={user.role}
              disabled={roleBusy}
              onChange={(e) => void runRole(e.target.value)}
              className="rounded-lg border border-surface-3 bg-surface-1 px-2 py-1.5 text-sm text-ink-700 disabled:opacity-60"
            >
              <option value="user">User</option>
              <option value="admin">Admin</option>
            </select>
            {user.status === 'active' ? (
              <button
                onClick={() => void runSuspend()}
                disabled={suspending}
                className="rounded-lg border border-red-500/30 px-3 py-1.5 text-sm text-red-500 hover:bg-red-500/10 disabled:opacity-60"
              >
                {suspending ? 'Suspending…' : 'Suspend'}
              </button>
            ) : (
              <button
                onClick={() => void runReactivate()}
                disabled={reactivating}
                className="rounded-lg border border-green-500/30 px-3 py-1.5 text-sm text-green-600 hover:bg-green-500/10 disabled:opacity-60"
              >
                {reactivating ? 'Reactivating…' : 'Reactivate'}
              </button>
            )}
            <button
              onClick={() => {
                void (async () => {
                  const ok = await confirm(`Delete account ${user.email}? This cannot be undone.`, {
                    title: 'Delete account',
                    danger: true,
                    confirmText: 'Delete',
                  })
                  if (ok) runDelete()
                })()
              }}
              disabled={deleting}
              className="rounded-lg border border-red-500/30 px-3 py-1.5 text-sm text-red-500 hover:bg-red-500/10 disabled:opacity-60"
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </div>

        {limits && (
          <div className={anyBusy ? 'opacity-70' : ''}>
            <div className="text-xs font-medium uppercase tracking-wide text-ink-400">Usage limits</div>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <LimitField
                label="Concurrent"
                value={limits.max_concurrent_generations}
                unit="gen"
                busy={limitsBusy}
                onSet={(v) => patchLimits({ max_concurrent_generations: v }, 'Concurrency updated')}
                onInc={() => patchLimits({ max_concurrent_generations: limits.max_concurrent_generations + 1 }, 'Concurrency updated')}
                v="inc"
              />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-sm text-ink-700">
                <input
                  type="checkbox"
                  checked={limits.unlimited}
                  disabled={limitsBusy}
                  onChange={(e) => patchLimits({ unlimited: e.target.checked }, e.target.checked ? 'Set unlimited' : 'Removed unlimited')}
                />
                Unlimited quota
              </label>
              {limits.unlimited && (
                <span className="text-xs text-amber-600">
                  Unlimited: the concurrency cap and credit balances are not enforced for this user.
                </span>
              )}
            </div>
            <p className="mt-2 text-[11px] text-ink-400">
              A limit of -1 means no limit. Credit balances are the only spend control; trial and
              daily request counts are retired.
            </p>
          </div>
        )}

        <div>
          <div className="flex flex-wrap items-center justify-between gap-2"><div className="text-xs font-medium uppercase tracking-wide text-ink-400">Model access</div><button type="button" onClick={() => { void (async () => { const ok = await confirm('Remove every directly assigned model from this account? Auto mode will continue to use the globally configured Auto list.', { title: 'Remove all models', danger: true, confirmText: 'Remove all models' }); if (ok) void runRevokeAll() })() }} disabled={revokingAll || models.length === 0} className="rounded-lg border border-red-500/30 px-3 py-1.5 text-xs font-medium text-red-500 hover:bg-red-500/10 disabled:opacity-50">{revokingAll ? 'Removing…' : 'Remove all models'}</button></div>
          <p className="mt-1 text-xs text-ink-400">Removes direct model grants. Auto routing remains controlled by the global Auto allowlist.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {models.map((m) => (
              <span key={m.id} className="inline-flex items-center gap-1.5 rounded-lg bg-surface-2 px-2.5 py-1 text-sm text-ink-700">
                {m.display_name}
                <span className="text-[10px] text-ink-400 font-mono">{m.provider}/{m.model_identifier}</span>
                <button onClick={() => void runRevoke(m.id)} disabled={revoking} className="text-ink-400 hover:text-red-500 disabled:opacity-50" title="Revoke">✕</button>
              </span>
            ))}
            {models.length === 0 && <span className="text-sm text-ink-400">No models granted yet.</span>}
          </div>
          <select
            className="mt-2 rounded-lg border border-surface-3 bg-surface-1 px-2 py-1.5 text-sm text-ink-700 disabled:opacity-60"
            value=""
            disabled={granting}
            onChange={(e) => {
              if (e.target.value) void runGrant(Number(e.target.value))
            }}
          >
            <option value="">{granting ? 'Granting…' : 'Grant a model…'}</option>
            {availableModels.map((m) => (
              <option key={m.id} value={m.id}>{m.display_name} · {m.provider}/{m.model_identifier}</option>
            ))}
          </select>
        </div>
      </div>
    </div>
  )
}

function LimitField({
  label,
  value,
  unit,
  busy,
  onSet,
  onInc,
  v,
}: {
  label: string
  value: number
  unit: string
  busy: boolean
  onSet: (value: number) => void
  onInc: () => void
  v: 'grant' | 'inc'
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(value)
  const commit = () => {
    const n = Number(shown)
    if (Number.isFinite(n) && Math.trunc(n) !== value) onSet(Math.trunc(n))
    setDraft(null)
  }
  return (
    <div className="rounded-lg border border-surface-2 bg-surface-0 p-3">
      <div className="text-xs text-ink-400">{label}</div>
      <div className="mt-1 flex items-center gap-1">
        <input
          value={shown}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') setDraft(null)
          }}
          className="w-20 rounded border border-surface-3 bg-surface-0 px-1.5 py-0.5 text-sm font-semibold text-ink-900 outline-none focus:border-brand-400 disabled:opacity-60"
        />
        <span className="text-xs font-normal text-ink-400">{unit}</span>
      </div>
      <button onClick={onInc} disabled={busy} className="mt-1.5 text-xs text-brand-600 hover:underline disabled:opacity-50">
        {v === 'grant' ? '+ Grant requests' : '+ Increase'}
      </button>
    </div>
  )
}

// -------------------------------------------------------------------- Models
function ModelsTab() {
  const [models, setModels] = useState<AdminModel[]>([])
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<AdminModel | 'new' | null>(null)
  const confirm = useConfirm()

  const refresh = () => {
    setLoading(true)
    adminApi
      .models()
      .then(setModels)
      .catch((e) => setLoadErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [runToggle, toggling] = useMutation(
    (m: AdminModel) => adminApi.setModelEnabled(m.id, !m.enabled),
    { successMessage: 'Model updated', onSuccess: () => void refresh() },
  )
  const [runDelete, deleting] = useMutation(
    (id: number) => adminApi.retireModel(id),
    { successMessage: 'Model deleted', onSuccess: () => void refresh() },
  )
  const [runSetDefault] = useMutation(
    (id: number) => adminApi.setModelDefault(id),
    { successMessage: 'Default model set', onSuccess: () => void refresh() },
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink-500">
          Manage the model catalog. New models are added <b>disabled</b>; enable them
          only after verifying connectivity. Deleting a model removes it entirely
          while keeping conversation history (messages keep their text, without the
          model reference).
        </p>
        <button
          onClick={() => setEditing('new')}
          className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500"
        >
          New model
        </button>
      </div>

      <ImageModelSettings allModels={models} />

      {loadErr && <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{loadErr}</div>}

      <div className="overflow-hidden rounded-xl border border-surface-2">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-surface-2 bg-surface-1 text-xs uppercase tracking-wide text-ink-400">
            <tr>
              <th className="px-3 py-2">Model</th>
              <th className="px-3 py-2">Provider</th>
              <th className="px-3 py-2">Endpoint</th>
              <th className="px-3 py-2">Input</th>
              <th className="px-3 py-2">Output</th>
              <th className="px-3 py-2">Strength</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={8} className="px-3 py-4 text-sm text-ink-400">Loading...</td></tr>
            ) : (
              models.map((m) => (
                <tr key={m.id} className="border-b border-surface-2 last:border-0 hover:bg-surface-1/50">
                  <td className="px-3 py-2">
                    <div className="font-medium text-ink-900">{m.display_name}</div>
                    <div className="text-xs text-ink-400">
                      {m.is_default ? 'default · ' : ''}ctx {m.context_window ?? '?'} · out {m.max_output_tokens ?? '?'}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-ink-700">{m.provider}</td>
                  <td className="px-3 py-2 text-ink-500 font-mono text-xs">
                  {(() => {
                    const raw = m.endpoint_operations ? safeList(m.endpoint_operations) : []
                    return (raw.length ? raw : [m.endpoint_operation]).join(', ') || '—'
                  })()}
                  <div className="text-[10px] text-ink-400">{m.provider}/{m.model_identifier}</div>
                  </td>
                  <td className="px-3 py-2 text-ink-500">{safeList(m.input_modalities).join(', ') || '—'}</td>
                  <td className="px-3 py-2 text-ink-500">{safeList(m.output_modalities).join(', ') || '—'}</td>
                  <td className="px-3 py-2">
                    {m.manual_strength != null ? (
                      <span title="Owner-set strength (the model's quality ranking — the primary axis in Auto mode and the only axis in Strong mode)">
                        <span className="font-medium text-ink-900">{m.manual_strength}</span>
                        <span className="text-ink-400">/100</span>
                      </span>
                    ) : (
                      <span className="text-ink-400" title="No manual score set; treat as strength 0">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                      m.enabled ? 'bg-green-500/15 text-green-600' : 'bg-surface-3 text-ink-400'
                    }`}>{m.enabled ? 'Enabled' : 'Disabled'}</span>
                  </td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex justify-end gap-1">
                      <button onClick={() => setEditing(m)} className="rounded p-1 text-[12px] text-brand-600 hover:bg-brand-500/10">Edit</button>
                      <button onClick={() => void runToggle(m)} disabled={toggling} className="rounded p-1 text-[12px] text-ink-500 hover:bg-surface-2">{m.enabled ? 'Disable' : 'Enable'}</button>
                      {!m.is_default && <button onClick={() => void runSetDefault(m.id)} className="rounded p-1 text-[12px] text-emerald-500 hover:bg-emerald-500/10">Default</button>}
                      <button
  onClick={() => {
    void (async () => {
      const ok = await confirm(
        `Delete ${m.display_name}? This removes it permanently (conversation history is kept).`,
        { title: 'Delete model', danger: true, confirmText: 'Delete' },
      )
      if (ok) runDelete(m.id)
    })()
  }}
  disabled={deleting}
  className="rounded p-1 text-[12px] text-red-500 hover:bg-red-500/10"
>Delete</button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {editing !== null && (
        <ModelEditor
          model={editing}
          onDone={() => {
            setEditing(null)
            refresh()
          }}
        />
      )}
    </div>
  )
}

/** Choose which catalog model backs image generation vs. editing. Saves to
 *  app_config (image_generation_model / image_editing_model); an empty value
 *  clears the override so the tools auto-resolve. */
function ImageModelSettings({ allModels }: { allModels: AdminModel[] }) {
  const [gen, setGen] = useState<string>('')
  const [edit, setEdit] = useState<string>('')
  const [busy, setBusy] = useState<'gen' | 'edit' | null>(null)
  const toast = useToast()

  // Only image-capable, enabled models are valid picks.
  const imageModels = allModels.filter(
    (m) => {
      const ops = m.endpoint_operations ? safeList(m.endpoint_operations) : [m.endpoint_operation]
      return (
        m.enabled &&
        (ops.includes('image_generation') || ops.includes('image_editing'))
      )
    },
  )
  const toId = (m: AdminModel) => `${m.provider}/${m.model_identifier}`

  useEffect(() => {
    void (async () => {
      try {
        const [g, e] = await Promise.all([
          adminApi.getSetting('image_generation_model'),
          adminApi.getSetting('image_editing_model'),
        ])
        setGen(g.value)
        setEdit(e.value)
      } catch {
        /* ignore — fall back to empty */
      }
    })()
  }, [])

  const save = async (kind: 'gen' | 'edit', value: string) => {
    setBusy(kind)
    try {
      const key = kind === 'gen' ? 'image_generation_model' : 'image_editing_model'
      await adminApi.setSetting(key, value)
      if (kind === 'gen') setGen(value)
      else setEdit(value)
      toast.success(kind === 'gen' ? 'Image generation model set' : 'Image editing model set')
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const field = (
    label: string,
    value: string,
    kind: 'gen' | 'edit',
  ) => (
    <label className="block text-sm">
      <span className="mb-1 block font-medium text-ink-700">{label}</span>
      <div className="flex gap-2">
        <select
          value={value}
          onChange={(e) => void save(kind, e.target.value)}
          className="w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400"
        >
          <option value="">Auto (first enabled image model)</option>
          {imageModels.map((m) => (
            <option key={m.id} value={toId(m)}>
              {m.display_name} · {toId(m)}
            </option>
          ))}
        </select>
        {busy === kind && <span className="self-center text-sm text-ink-400">Saving…</span>}
      </div>
    </label>
  )

  if (imageModels.length === 0) {
    return (
      <div className="rounded-xl border border-surface-2 bg-surface-1 px-4 py-3 text-sm text-ink-500">
        No image-generation/editing models configured yet. Add one (Endpoint op: image generation) to pick it here.
      </div>
    )
  }

  return (
    <div className="grid gap-4 rounded-xl border border-surface-2 bg-surface-1 px-4 py-4 sm:grid-cols-2">
      {field('Image generation model', gen, 'gen')}
      {field('Image editing model', edit, 'edit')}
    </div>
  )
}

function safeList(s: string): string[] {
  try {
    const v = JSON.parse(s || '[]')
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

function ModelEditor({ model, onDone }: { model: AdminModel | 'new'; onDone: () => void }) {
  const isNew = model === 'new'
  const [provider, setProvider] = useState(model === 'new' ? 'logfare' : model.provider)
  const [endpoints, setEndpoints] = useState<AdminEndpoint[]>([])
  useEffect(() => {
    adminApi.endpoints().then(setEndpoints).catch(() => setEndpoints([]))
  }, [])
  // Keep the current provider selectable even if it is not in the list yet.
  const providerOptions = endpoints.some((e) => e.name === provider)
    ? endpoints
    : [...endpoints, { name: provider, label: provider } as AdminEndpoint]
  const [identifier, setIdentifier] = useState(model === 'new' ? '' : model.model_identifier)
  const [displayName, setDisplayName] = useState(model === 'new' ? '' : model.display_name)
  const [endpointOp, setEndpointOp] = useState(model === 'new' ? 'chat' : model.endpoint_operation)
  const [ops, setOps] = useState<string[]>(
    model === 'new'
      ? ['chat']
      : (() => {
          const raw = model.endpoint_operations ? safeList(model.endpoint_operations) : []
          return raw.length ? raw : [model.endpoint_operation].filter(Boolean)
        })(),
  )
  const [enabled, setEnabled] = useState(model === 'new' ? false : model.enabled)
  const [inputMods, setInputMods] = useState<string[]>(model === 'new' ? ['text'] : safeList(model.input_modalities))
  const [outputMods, setOutputMods] = useState<string[]>(model === 'new' ? ['text'] : safeList(model.output_modalities))
  const [ctx, setCtx] = useState<string>(model === 'new' ? '' : (model.context_window ?? '').toString())
  const [maxOut, setMaxOut] = useState<string>(model === 'new' ? '' : (model.max_output_tokens ?? '').toString())
  const [streaming, setStreaming] = useState(model === 'new' ? true : model.supports_streaming)
  const [tools, setTools] = useState(model === 'new' ? false : model.supports_tools)
  const [sortOrder, setSortOrder] = useState<number>(model === 'new' ? modelsSortNext() : model.sort_order)
  const [manualStrength, setManualStrength] = useState<string>(
    model === 'new' ? '' : (model.manual_strength ?? '').toString(),
  )
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    const ctxNum = ctx.trim() === '' ? null : Number(ctx)
    const outNum = maxOut.trim() === '' ? null : Number(maxOut)
    const strengthNum = manualStrength.trim() === '' ? null : Number(manualStrength)
    if (ctx.trim() !== '' && (!Number.isInteger(ctxNum) || (ctxNum as number) <= 0)) { setErr('Context window must be a positive integer'); return }
    if (maxOut.trim() !== '' && (!Number.isInteger(outNum) || (outNum as number) <= 0)) { setErr('Max output tokens must be a positive integer'); return }
    if (manualStrength.trim() !== '' && (Number.isNaN(strengthNum as number) || (strengthNum as number) < 0 || (strengthNum as number) > 100)) { setErr('Strength must be between 0 and 100 (leave empty for auto)'); return }
    setErr(null); setBusy(true)
    try {
      if (isNew) {
        await adminApi.createModel({ provider, model_identifier: identifier.trim(), display_name: displayName.trim(), endpoint_operation: endpointOp, endpoint_operations: ops, enabled, input_modalities: inputMods, output_modalities: outputMods, context_window: ctxNum, max_output_tokens: outNum, supports_streaming: streaming, supports_tools: tools, sort_order: sortOrder, manual_strength: strengthNum })
      } else if (typeof model !== 'string') {
        await adminApi.updateModel(model.id, { display_name: displayName.trim(), endpoint_operation: endpointOp, endpoint_operations: ops, input_modalities: inputMods, output_modalities: outputMods, context_window: ctxNum, max_output_tokens: outNum, supports_streaming: streaming, supports_tools: tools, manual_strength: strengthNum })
      }
      onDone()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onDone}>
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 text-lg font-semibold text-ink-900">{isNew ? 'New model' : 'Edit model'}</div>

        <label className="mb-3 block">
          <span className="mb-1 block text-sm font-medium text-ink-700">Display name (user-facing)</span>
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className={inputCls} placeholder="auto" />
        </label>

        <div className="mb-3 grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-ink-700">Inference provider</span>
            <select value={provider} disabled={!isNew} onChange={(e) => setProvider(e.target.value)} className={`${inputCls} ${!isNew ? 'opacity-60' : ''}`}>
              {providerOptions.map((e) => (
                <option key={e.name} value={e.name}>{e.label || e.name}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-ink-700">Internal provider model ID</span>
            <input value={identifier} disabled={!isNew} onChange={(e) => setIdentifier(e.target.value)} className={`${inputCls} ${!isNew ? 'opacity-60' : ''}`} placeholder="model-name" />
          </label>
        </div>

        <label className="mb-3 block">
          <span className="mb-1 block text-sm font-medium text-ink-700">Endpoint operation</span>
          <select value={endpointOp} onChange={(e) => setEndpointOp(e.target.value)} className={inputCls}>
            <option value="chat">Chat completions</option>
            <option value="image_generation">Image generation</option>
            <option value="image_editing">Image editing</option>
            <option value="video_generation">Video generation</option>
            <option value="audio_generation">Audio generation</option>
            <option value="audio_transcription">Audio transcription</option>
            <option value="embeddings">Embeddings</option>
          </select>
        </label>

        <MultiSelect
          label="All operations this model can do (one model can do several, e.g. chat AND image generation)"
          options={['chat', 'image_generation', 'image_editing', 'video_generation', 'audio_generation', 'audio_transcription', 'embeddings']}
          value={ops}
          onChange={setOps}
        />

        <div className="mb-3 grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-ink-700">Context window</span>
            <input value={ctx} onChange={(e) => setCtx(e.target.value)} className={inputCls} placeholder="e.g. 8192" inputMode="numeric" />
          </label>
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-ink-700">Max output tokens</span>
            <input value={maxOut} onChange={(e) => setMaxOut(e.target.value)} className={inputCls} placeholder="e.g. 1024" inputMode="numeric" />
          </label>
        </div>

        <MultiSelect label="Supported input modalities" options={['text', 'image', 'video']} value={inputMods} onChange={setInputMods} />
        <MultiSelect label="Supported output modalities" options={['text', 'image', 'video', 'audio']} value={outputMods} onChange={setOutputMods} />

        <label className="mb-3 block">
          <span className="mb-1 block text-sm font-medium text-ink-700">Strength score (0–100, optional)</span>
          <input value={manualStrength} onChange={(e) => setManualStrength(e.target.value)} className={inputCls} placeholder="e.g. 82 (leave empty for auto)" inputMode="decimal" />
          <span className="mt-1 block text-xs text-ink-400">
            Your own capability ranking copied from the provider (e.g. OpenRouter). This is the
            ONLY source of "how good the model is" — probes never measure strength, only speed and
            reliability. Leave empty for 0. This is the primary axis of Auto mode and the
            only axis of Strong mode, so a higher score wins unless the turn needs a
            capability the model lacks.
          </span>
        </label>

        <div className="mb-4 grid grid-cols-3 gap-3">
          <Toggle label="Streaming" checked={streaming} onChange={setStreaming} />
          <Toggle label="Tool calling" checked={tools} onChange={setTools} />
          <label className="block">
            <span className="mb-1 block text-xs text-ink-500">Sort order</span>
            <input value={sortOrder} onChange={(e) => setSortOrder(Number(e.target.value) || 0)} type="number" className={inputCls} />
          </label>
        </div>
        <div className="mb-4">
          <Toggle label="Enabled" checked={enabled} onChange={setEnabled} />
          <p className="mt-1 text-xs text-ink-400">(New model: because you own this, enable at your discretion; catalog-synced models are added disabled.)</p>
        </div>

        {err && <div className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{err}</div>}

        <div className="flex justify-end gap-2">
          <button onClick={onDone} className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2">Cancel</button>
          <button onClick={() => void submit()} disabled={busy} className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-50">
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

function MultiSelect({ label, options, value, onChange }: { label: string; options: string[]; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="mb-3">
      <span className="mb-1 block text-sm font-medium text-ink-700">{label}</span>
      <div className="flex flex-wrap gap-2">
        {options.map((opt) => {
          const on = value.includes(opt)
          return (
            <button
              key={opt}
              type="button"
              onClick={() => onChange(on ? value.filter((x) => x !== opt) : [...value, opt])}
              className={`rounded-lg px-3 py-1 text-[13px] font-medium capitalize transition-colors ${
                on ? 'bg-brand-500/15 text-brand-600 ring-1 ring-brand-400/40' : 'bg-surface-2 text-ink-500 hover:bg-surface-3'
              }`}
            >
              {opt}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm text-ink-700">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  )
}

let _sortCounter = -1
function modelsSortNext(): number {
  _sortCounter += 1
  return _sortCounter
}

const inputCls =
  'w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400'

function ToolsTab() {
  const [tools, setTools] = useState<AdminTool[]>([])
  const [usage, setUsage] = useState<[string, number, number][]>([])
  const [loadErr, setLoadErr] = useState<string | null>(null)

  const refresh = () => {
    Promise.all([adminApi.tools(), adminApi.toolUsage()])
      .then(([t, u]) => {
        setTools(t)
        setUsage(u)
      })
      .catch((e) => setLoadErr(e instanceof Error ? e.message : String(e)))
  }

  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [runToggle] = useMutation(
    (t: AdminTool) => adminApi.setToolEnabled(t.id, !t.enabled),
    { successMessage: 'Tool updated', onSuccess: () => void refresh() },
  )

  const usageMap = new Map(usage.map(([id, ok, failed]) => [id, { ok, failed }]))

  return (
    <div className="space-y-4">
      {loadErr && <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600">{loadErr}</div>}
      <p className="text-sm text-ink-500">
        Tools run server-side with argument validation, timeouts and per-turn limits. Enable them
        globally here; per-user overrides are managed per account.
      </p>
      <WebSearchSettings />
      <EmbeddingSettings />
      <div className="grid gap-2">
        {tools.map((t) => {
          const u = usageMap.get(t.id)
          return (
            <div key={t.id} className="flex items-center justify-between gap-3 rounded-xl border border-surface-2 bg-surface-1 px-4 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-medium text-ink-900">
                  {t.display_name}
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    t.enabled ? 'bg-green-500/15 text-green-600' : 'bg-surface-3 text-ink-400'
                  }`}>{t.enabled ? 'On' : 'Off'}</span>
                </div>
                <div className="mt-0.5 text-xs text-ink-400">{t.description}</div>
                {u && (
                  <div className="mt-1 text-[11px] text-ink-400">
                    {u.ok} completed · {u.failed} failed
                  </div>
                )}
              </div>
              <button
                onClick={() => void runToggle(t)}
                className="shrink-0 rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2"
              >
                {t.enabled ? 'Disable' : 'Enable'}
              </button>
            </div>
          )
        })}
        {tools.length === 0 && <div className="text-sm text-ink-400">No tools registered.</div>}
      </div>
    </div>
  )
}

// --------------------------------------------------------------------- Audit
function AuditTab() {
  const [rows, setRows] = useState<AuditRow[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    adminApi.audit().then(setRows).catch((e) => setError(e.message))
  }, [])
  if (error) return <div className="text-sm text-red-500">{error}</div>
  return (
    <div className="overflow-hidden rounded-xl border border-surface-2">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-surface-2 bg-surface-1 text-xs uppercase tracking-wide text-ink-400">
          <tr>
            <th className="px-3 py-2">Time</th>
            <th className="px-3 py-2">Action</th>
            <th className="px-3 py-2">Admin</th>
            <th className="px-3 py-2">Target</th>
            <th className="px-3 py-2">Details</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-surface-2 last:border-0">
              <td className="px-3 py-2 text-xs text-ink-400">{formatRelativeTime(r.created_at)}</td>
              <td className="px-3 py-2 font-mono text-xs text-ink-700">{r.action}</td>
              <td className="px-3 py-2 text-xs text-ink-500">#{r.admin_user_id}</td>
              <td className="px-3 py-2 text-xs text-ink-500">{r.target_user_id ? `#${r.target_user_id}` : '—'}</td>
              <td className="px-3 py-2 text-xs text-ink-500">{r.details ?? '—'}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr><td colSpan={5} className="px-3 py-4 text-sm text-ink-400">No audit records yet.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
// ------------------------------------------------------------------ Support inbox
// User support messages (POST /api/support from the public Support page).

function SupportInbox() {
  const toast = useToast()
  const confirm = useConfirm()
  const [status, setStatus] = useState<'open' | 'resolved' | 'dismissed'>('open')
  const [rows, setRows] = useState<SupportMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [notes, setNotes] = useState<Record<number, string>>({})

  const refresh = () => {
    setLoading(true)
    supportApi
      .list(status)
      .then((r) => setRows(r.messages ?? []))
      .catch((e) => setErr(errorMessage(e)))
      .finally(() => setLoading(false))
  }
  useEffect(refresh, [status])

  const resolve = async (id: number, next: 'resolved' | 'dismissed') => {
    const note = notes[id]?.trim() || undefined
    if (next === 'dismissed' && !note) {
      const ok = await confirm('Dismiss without a note? The user will see the message as dismissed without an admin reply.')
      if (!ok) return
    }
    try {
      await supportApi.resolve(id, next, note)
      toast.success(next === 'resolved' ? 'Marked resolved.' : 'Dismissed.')
      refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  return (
    <section className="flex flex-col gap-3" data-testid="support-inbox">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-ink-700">Support inbox</h2>
        <div className="flex gap-1">
          {(['open', 'resolved', 'dismissed'] as const).map((s) => (
            <button
              key={s}
              onClick={() => setStatus(s)}
              className={`rounded-lg px-2.5 py-1 text-[12px] font-medium capitalize ${
                status === s ? 'bg-surface-2 text-ink-900' : 'text-ink-500 hover:bg-surface-2/60'
              }`}
              data-testid={`support-tab-${s}`}
            >
              {s}
            </button>
          ))}
        </div>
      </div>
      {loading ? (
        <p className="text-sm text-ink-400">Loading…</p>
      ) : err ? (
        <p className="text-sm text-red-600">{err}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-ink-400">No {status} messages.</p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map((m) => (
            <div key={m.id} className="rounded-xl border border-surface-3 bg-surface-0 p-3.5" data-testid={`support-row-${m.id}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className="text-[13px] font-medium text-ink-900">{m.subject}</span>
                  <span className="ml-2 text-[11.5px] text-ink-400">
                    from {m.username || `user #${m.user_id}`} · {new Date(m.created_at * 1000).toLocaleString()}
                  </span>
                </div>
                <div className="flex gap-1.5">
                  <button
                    onClick={() => void resolve(m.id, 'resolved')}
                    className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-emerald-500"
                    data-testid={`support-resolve-${m.id}`}
                  >
                    Resolve
                  </button>
                  <button
                    onClick={() => void resolve(m.id, 'dismissed')}
                    className="rounded-lg border border-surface-3 px-2.5 py-1 text-[11.5px] font-medium text-ink-500 hover:bg-surface-2"
                    data-testid={`support-dismiss-${m.id}`}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
              <p className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink-600">{m.body}</p>
              {m.admin_note && (
                <p className="mt-1.5 rounded-lg bg-surface-2 px-2.5 py-1.5 text-[12px] text-ink-700">
                  <span className="font-semibold">Note:</span> {m.admin_note}
                </p>
              )}
              <input
                value={notes[m.id] ?? ''}
                onChange={(e) => setNotes((p) => ({ ...p, [m.id]: e.target.value }))}
                placeholder="Reply note shown to the user (optional)"
                className="mt-2 w-full rounded-lg border border-surface-3 bg-surface-1 px-2.5 py-1.5 text-[12.5px] text-ink-900 outline-none focus:border-brand-400"
                data-testid={`support-note-${m.id}`}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

// ------------------------------------------------------------------ Feedback card
// Like/dislike aggregate from message_feedback (users rate responses in chat).

function FeedbackSummaryCard() {
  const [summary, setSummary] = useState<FeedbackSummary | null>(null)
  useEffect(() => {
    feedbackApi
      .summary()
      .then(setSummary)
      .catch(() => undefined)
  }, [])
  if (!summary) return null
  const total = summary.likes + summary.dislikes
  if (total === 0) return null
  const pct = Math.round((summary.likes / total) * 100)
  return (
    <div className="rounded-xl border border-surface-2 bg-surface-1 p-4" data-testid="feedback-summary">
      <div className="text-sm font-medium text-ink-900">Response feedback</div>
      <div className="mt-2 flex items-center gap-3 text-sm">
        <span className="text-emerald-600">👍 {summary.likes}</span>
        <span className="text-red-600">👎 {summary.dislikes}</span>
        <span className="text-ink-400">{pct}% positive</span>
      </div>
      {summary.recent.some((r) => r.reason) && (
        <div className="mt-2 space-y-1">
          {summary.recent
            .filter((r) => r.reason)
            .slice(0, 5)
            .map((r, i) => (
              <div key={i} className="text-[12px] text-ink-500">
                <span className={r.rating === 'like' ? 'text-emerald-600' : 'text-red-600'}>
                  {r.rating === 'like' ? '👍' : '👎'}
                </span>{' '}
                {r.reason}
              </div>
            ))}
        </div>
      )}
    </div>
  )
}
