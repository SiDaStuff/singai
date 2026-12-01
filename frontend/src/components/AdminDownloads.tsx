// Admin → Downloads: manage the per-platform version + installer URLs that the
// public download page and the desktop update-check read from `GET /api/releases`.
// Admins set the current version string and a direct HTTPS download URL per
// platform (typically a GitHub Release asset link), plus release notes.
import { useEffect, useState } from 'react'
import { Trash2, Save, Download, ExternalLink } from 'lucide-react'
import { adminApi, type PlatformRelease, type ReleasesConfig, type WorkspacePlatform } from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'

const PLATFORMS: WorkspacePlatform[] = ['windows', 'macos', 'linux', 'android']
const PLATFORM_LABEL: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
}

function emptyRelease(platform: string): PlatformRelease {
  return { platform, version: '', url: '', label: PLATFORM_LABEL[platform] ?? platform, note: '', enabled: false }
}

export function DownloadsAdmin() {
  const toast = useToast()
  const [cfg, setCfg] = useState<ReleasesConfig>({
    latest_version: '',
    notes: '',
    platforms: PLATFORMS.map(emptyRelease),
  })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let live = true
    adminApi
      .getReleases()
      .then((c) => {
        if (!live) return
        // Ensure every known platform has a row (missing → hidden/disabled).
        const merged: PlatformRelease[] = PLATFORMS.map((p) =>
          c.platforms.find((x) => x.platform === p) ?? emptyRelease(p),
        )
        setCfg({ latest_version: c.latest_version, notes: c.notes, platforms: merged })
      })
      .catch((e) => toast.error(errorMessage(e)))
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const update = (i: number, patch: Partial<PlatformRelease>) => {
    setCfg((c) => ({
      ...c,
      platforms: c.platforms.map((p, idx) => (idx === i ? { ...p, ...patch } : p)),
    }))
  }

  const save = async () => {
    setSaving(true)
    try {
      // Drop empty/disabled rows with no version so they don't publish blanks.
      const cleaned = {
        ...cfg,
        platforms: cfg.platforms
          .filter((p) => p.enabled && (p.version || p.url))
          .map((p) => ({ ...p, url: p.url.trim() })),
      }
      const saved = await adminApi.setReleases(cleaned)
      const merged = PLATFORMS.map((p) => saved.platforms.find((x) => x.platform === p) ?? emptyRelease(p))
      setCfg({ latest_version: saved.latest_version, notes: saved.notes, platforms: merged })
      toast.success('Download links saved')
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-surface-2 text-brand-600">
          <Download size={18} />
        </span>
        <div>
          <h2 className="font-semibold text-ink-900">App downloads</h2>
          <p className="text-[13px] text-ink-500">
            Sets the version + installer URL shown on the public download page and checked by the desktop app.
          </p>
        </div>
      </div>

      <div className="grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="text-[12px] font-medium text-ink-600">Latest version</label>
          <input
            value={cfg.latest_version}
            onChange={(e) => setCfg((c) => ({ ...c, latest_version: e.target.value }))}
            placeholder="e.g. 0.2.0"
            className="mt-1 w-full rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
          />
        </div>
        <div className="sm:col-span-2">
          <label className="text-[12px] font-medium text-ink-600">Release notes</label>
          <textarea
            value={cfg.notes}
            onChange={(e) => setCfg((c) => ({ ...c, notes: e.target.value }))}
            rows={3}
            placeholder="Short changelog shown below the download buttons."
            className="mt-1 w-full resize-y rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
          />
        </div>
      </div>

      <div className="space-y-3">
        {cfg.platforms.map((p, i) => (
          <div key={p.platform} className="rounded-xl border border-surface-2 bg-surface-1 p-4">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-sm font-medium text-ink-800">
                <input
                  type="checkbox"
                  checked={p.enabled}
                  onChange={(e) => update(i, { enabled: e.target.checked })}
                  className="h-4 w-4 accent-brand-600"
                />
                {PLATFORM_LABEL[p.platform] ?? p.platform}
              </label>
              <button
                type="button"
                onClick={() => update(i, { ...emptyRelease(p.platform), enabled: false })}
                className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-500 transition-colors hover:bg-surface-2 hover:text-red-600"
              >
                <Trash2 size={13} /> Clear
              </button>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                value={p.version}
                onChange={(e) => update(i, { version: e.target.value })}
                placeholder="Version, e.g. 0.2.0"
                className="rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
              />
              <input
                value={p.label || PLATFORM_LABEL[p.platform]}
                onChange={(e) => update(i, { label: e.target.value })}
                placeholder="Label, e.g. Windows 10/11"
                className="rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
              />
            </div>
            <input
              value={p.url}
              onChange={(e) => update(i, { url: e.target.value })}
              placeholder="Direct installer URL (e.g. your GitHub release asset link)"
              className="mt-2 w-full rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
            />
            <input
              value={p.note}
              onChange={(e) => update(i, { note: e.target.value })}
              placeholder="Note, e.g. NSIS installer · x64"
              className="mt-2 w-full rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
            />
            {p.url && (
              <a
                href={p.url}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-[12px] text-brand-600 hover:underline"
              >
                <ExternalLink size={12} /> Test link
              </a>
            )}
          </div>
        ))}
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || loading}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-50"
        >
          <Save size={15} /> {saving ? 'Saving…' : 'Save downloads'}
        </button>
        <span className="text-[12px] text-ink-500">
          {loading ? 'Loading…' : 'Published to the public download page + desktop update check.'}
        </span>
      </div>
    </div>
  )
}