import { Download, ExternalLink, RefreshCw } from 'lucide-react'
import { HISTORY_URL, updates, useUpdates, type PrepareInstall, type UpdateState } from '../lib/updateCheck'
import { isAndroid } from '../lib/workspaceBridge'

export type InstallGuard = { blocked: string; prepare: PrepareInstall }

function status({ phase, progress, error }: UpdateState) {
  switch (phase) {
    case 'checking': return 'Checking for updates…'
    case 'current': return 'Workspace is up to date'
    case 'available': return error ? 'Download failed' : 'Update available'
    case 'ready': return 'Update ready'
    case 'installing': return isAndroid() ? 'Opening installer…' : 'Preparing to restart…'
    case 'downloading': {
      if (!progress) return 'Downloading update…'
      const { downloaded, total } = progress
      return total && total > 0
        ? 'Downloading · ' + Math.min(100, Math.floor(downloaded * 100 / total)) + '%'
        : 'Downloading · ' + (downloaded / 1048576).toFixed(1) + ' MB'
    }
    default: return error ? 'Update check failed' : 'Ready to check'
  }
}

function DownloadProgress({ state }: { state: UpdateState }) {
  if (state.phase !== 'downloading' || !state.progress?.total) return null
  const percent = Math.min(100, Math.floor(state.progress.downloaded * 100 / state.progress.total))
  return (
    <div role="progressbar" aria-label="Update download" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} className="h-1 overflow-hidden rounded-full bg-surface-3">
      <div className="h-full bg-brand-600" style={{ width: percent + '%' }} />
    </div>
  )
}

const action = 'inline-flex items-center justify-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 font-medium text-white hover:bg-brand-500 disabled:opacity-50'

function UpdateAction({ state, guard }: { state: UpdateState; guard: InstallGuard }) {
  const release = state.release
  if (state.phase === 'ready') {
    return <button type="button" disabled={!!guard.blocked} title={guard.blocked || undefined} className={action} onClick={() => void updates.install(guard.prepare)}>{isAndroid() ? 'Install update' : 'Restart to update'}</button>
  }
  if (state.phase !== 'available' || !release) return null
  if (release.manual) {
    return <a className={action} href={release.url} target="_blank" rel="noopener noreferrer">{isAndroid() ? 'Open Google Play' : 'View release'} <ExternalLink size={13} /></a>
  }
  return <button type="button" className={action} onClick={() => void updates.download()}>{state.error ? 'Retry download' : 'Download update'}</button>
}

/** Compact, dismissible sidebar notice. Settings stays available after Later. */
export function UpdateBanner({ collapsed, guard, onDetails }: {
  collapsed: boolean; guard: InstallGuard; onDetails: () => void
}) {
  const state = useUpdates()
  if (!state.release || state.dismissed) return null
  const title = status(state)
  const reason = state.error || (state.phase === 'ready' && guard.blocked)
  return (
    <div data-testid="update-banner" className="mx-2 mb-2 shrink-0 text-xs">
      {collapsed && <button type="button" title={title} aria-label={title + '. Open update settings'} onClick={onDetails} className="hidden h-10 w-full items-center justify-center rounded-lg text-brand-600 hover:bg-surface-2 lg:flex"><Download size={19} /></button>}
      <div className={'space-y-2 rounded-xl border border-surface-3 bg-surface-0 p-2.5 ' + (collapsed ? 'lg:hidden' : '')}>
        <button type="button" onClick={onDetails} title="Open update settings" className="flex w-full items-center gap-2 text-left hover:text-brand-600">
          <Download className="shrink-0 text-brand-600" size={17} />
          <span className="min-w-0"><strong className="block font-semibold">{title}</strong><span className="block truncate text-ink-500">Workspace v{state.release.version}</span></span>
        </button>
        <DownloadProgress state={state} />
        {reason && <p role="status" className="line-clamp-3 text-ink-600 [overflow-wrap:anywhere]">{reason}</p>}
        <div className="flex flex-wrap items-center gap-1">
          <UpdateAction state={state} guard={guard} />
          {state.phase !== 'installing' && <button type="button" onClick={updates.dismiss} className="rounded-lg px-2 py-2 text-ink-600 hover:bg-surface-2">Later</button>}
        </div>
      </div>
    </div>
  )
}

export function UpdateDetails({ guard, state }: { guard: InstallGuard; state: UpdateState }) {
  const { release, phase, checkedAt, error, runningVersion } = state
  return (
    <div className="space-y-3 rounded-2xl border border-surface-3 p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
          <p role="status" className="font-medium text-ink-900">{status(state)}{release && ' · v' + release.version}</p>
          <p className="text-xs text-ink-500">Workspace {runningVersion && 'v' + runningVersion}{checkedAt > 0 && ' · Last checked ' + new Date(checkedAt).toLocaleString()}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <UpdateAction state={state} guard={guard} />
          {phase !== 'ready' && phase !== 'installing' && <button type="button" disabled={updates.working} onClick={() => void updates.check()} className="inline-flex items-center gap-2 rounded-lg border border-surface-3 px-3 py-2 text-ink-800 hover:bg-surface-2 disabled:opacity-50"><RefreshCw size={14} /> Check for updates</button>}
        </div>
      </div>
      <DownloadProgress state={state} />
      {error && <p role="alert" className="text-xs text-red-600 [overflow-wrap:anywhere]">{error}</p>}
      {phase === 'ready' && <p className="text-xs text-ink-600">{guard.blocked || (isAndroid() ? 'Confirm installation in Android. If prompted, allow Workspace to install this update and try again.' : 'Workspace will save your chat drafts before restarting.')}</p>}
      {release?.notes && <div className="border-t border-surface-2 pt-3">
        <h3 className="font-medium text-ink-800">What’s new</h3>
        <p className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap text-sm text-ink-600 [overflow-wrap:anywhere]">{release.notes}</p>
      </div>}
      <a href={HISTORY_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-xs font-medium text-brand-600 hover:underline">Version history <ExternalLink size={12} /></a>
    </div>
  )
}
