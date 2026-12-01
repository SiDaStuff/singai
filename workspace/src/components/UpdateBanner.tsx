// UpdateBanner (desktop only): a slim, dismissible banner shown when the
// backend reports a newer Workspace build than the one running. Clicking
// "Download" opens the installer URL; the banner hides for the session via
// local state but re-appears on the next launch until the app is updated.
import { useState } from 'react'
import { Download, X, RefreshCw } from 'lucide-react'
import { useUpdateCheck } from '../lib/updateCheck'

export function UpdateBanner() {
  const { info } = useUpdateCheck(true)
  const [dismissed, setDismissed] = useState(false)

  if (!info.available || dismissed) return null

  return (
    <div
      role="status"
      data-testid="update-banner"
      className="flex items-center gap-3 border-b border-brand-500/30 bg-brand-500/10 px-4 py-2"
    >
      <RefreshCw size={15} className="shrink-0 text-brand-700 dark:text-brand-300" />
      <span className="min-w-0 flex-1 truncate text-[13px] text-ink-800 dark:text-ink-100">
        A new version of Workspace is available
        {info.latestVersion ? <> (v{info.latestVersion})</> : null}
        <span className="ml-2 hidden text-ink-500 sm:inline">
          You're running v{info.runningVersion || '?'}.
        </span>
      </span>
      {info.downloadUrl ? (
        <a
          href={info.downloadUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1 text-[12.5px] font-medium text-white transition-colors hover:bg-brand-500"
        >
          <Download size={13} /> Download
        </a>
      ) : null}
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss update notice"
        className="shrink-0 rounded p-1 text-ink-400 transition-colors hover:bg-surface-2 hover:text-ink-700"
      >
        <X size={15} />
      </button>
    </div>
  )
}