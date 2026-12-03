// Admin → Downloads: manage the per-platform version + installer URLs that the
// public download page and the desktop update-check read from `GET /api/releases`.
// Admins set the current version string, an optional default link, and any
// number of per-architecture links (x64 / arm64 / x86 / …) per platform — each
// may be left blank. Typically these are GitHub Release asset URLs.
import { useEffect, useState } from 'react'
import { Trash2, Save, Download, ExternalLink, Plus } from 'lucide-react'
import {
  adminApi,
  type ArchRelease,
  type PlatformRelease,
  type ReleasesConfig,
  type WorkspacePlatform,
} from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'

const PLATFORMS: WorkspacePlatform[] = ['windows', 'macos', 'linux', 'android']
const PLATFORM_LABEL: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
}
// Suggested architectures per platform (all optional — admin can add any tag).
const SUGGESTED_ARCHS: Record<string, string[]> = {
  windows: ['x64', 'arm64', 'x86'],
  macos: ['arm64', 'x64'],
  linux: ['x64', 'arm64', 'x86'],
  android: ['arm64', 'armv7', 'x86_64', 'x86'],
}

function emptyRelease(platform: string): PlatformRelease {
  return {
    platform,
    version: '',
    url: '',
    label: PLATFORM_LABEL[platform] ?? platform,
    note: '',
    enabled: false,
    architectures: [],
  }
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
        const merged: PlatformRelease[] = PLATFORMS.map((p) => {
          const found = c.platforms.find((x) => x.platform === p)
          return found ? { ...found, architectures: found.architectures ?? [] } : emptyRelease(p)
        })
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

  const updateArch = (pi: number, ai: number, patch: Partial<ArchRelease>) => {
    setCfg((c) => ({
      ...c,
      platforms: c.platforms.map((p, idx) =>
        idx === pi
          ? { ...p, architectures: p.architectures.map((a, j) => (j === ai ? { ...a, ...patch } : a)) }
          : p,
      ),
    }))
  }

  const addArch = (pi: number, arch = '') => {
    setCfg((c) => ({
      ...c,
      platforms: c.platforms.map((p, idx) =>
        idx === pi ? { ...p, architectures: [...p.architectures, { arch, url: '', note: '' }] } : p,
      ),
    }))
  }

  const removeArch = (pi: number, ai: number) => {
    setCfg((c) => ({
      ...c,
      platforms: c.platforms.map((p, idx) =>
        idx === pi ? { ...p, architectures: p.architectures.filter((_, j) => j !== ai) } : p,
      ),
    }))
  }

  const save = async () => {
    setSaving(true)
    try {
      // Drop disabled platforms and blank arch rows; keep enabled platforms even
      // if they only have per-arch links (or only a default link).
      const cleaned = {
        ...cfg,
        platforms: cfg.platforms
          .filter((p) => p.enabled)
          .map((p) => ({
            ...p,
            url: p.url.trim(),
            architectures: p.architectures
              .map((a) => ({ ...a, arch: a.arch.trim(), url: a.url.trim(), note: a.note.trim() }))
              .filter((a) => a.arch && a.url),
          })),
      }
      const saved = await adminApi.setReleases(cleaned)
      const merged = PLATFORMS.map((p) => {
        const found = saved.platforms.find((x) => x.platform === p)
        return found ? { ...found, architectures: found.architectures ?? [] } : emptyRelease(p)
      })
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
            Sets the version + installer links shown on the public download page and checked by the
            desktop app. Add one link per architecture, or leave a platform blank.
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

            {/* Per-architecture links */}
            <div className="mt-3 rounded-lg border border-surface-2 bg-surface-0/40 p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[12px] font-medium text-ink-600">Architecture links</span>
                <button
                  type="button"
                  onClick={() => addArch(i)}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-brand-600 transition-colors hover:bg-brand-500/10"
                >
                  <Plus size={13} /> Add architecture
                </button>
              </div>
              {p.architectures.length === 0 && (
                <p className="text-[12px] text-ink-500">
                  No per-arch links. Add one per architecture, or use the default link below.
                </p>
              )}
              <div className="space-y-2">
                {p.architectures.map((a, ai) => (
                  <div key={ai} className="flex flex-wrap items-center gap-2">
                    <input
                      value={a.arch}
                      onChange={(e) => updateArch(i, ai, { arch: e.target.value })}
                      placeholder="arch (x64)"
                      list={`archs-${p.platform}`}
                      className="w-24 rounded-lg border border-surface-3 bg-surface-0 px-2 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
                    />
                    <input
                      value={a.url}
                      onChange={(e) => updateArch(i, ai, { url: e.target.value })}
                      placeholder="Installer URL for this architecture"
                      className="min-w-0 flex-1 rounded-lg border border-surface-3 bg-surface-0 px-2 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
                    />
                    <input
                      value={a.note}
                      onChange={(e) => updateArch(i, ai, { note: e.target.value })}
                      placeholder="note (optional)"
                      className="w-32 rounded-lg border border-surface-3 bg-surface-0 px-2 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
                    />
                    {a.url && (
                      <a
                        href={a.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center text-brand-600 hover:underline"
                        aria-label="Test link"
                      >
                        <ExternalLink size={13} />
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => removeArch(i, ai)}
                      className="rounded p-1 text-ink-400 transition-colors hover:bg-surface-2 hover:text-red-600"
                      aria-label="Remove architecture"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
              <datalist id={`archs-${p.platform}`}>
                {(SUGGESTED_ARCHS[p.platform] ?? []).map((a) => (
                  <option key={a} value={a} />
                ))}
              </datalist>
            </div>

            {/* Optional default link (used only when no arch links are set) */}
            <input
              value={p.url}
              onChange={(e) => update(i, { url: e.target.value })}
              placeholder="Default link (optional — used only if no architecture links above)"
              className="mt-2 w-full rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
            />
            <input
              value={p.note}
              onChange={(e) => update(i, { note: e.target.value })}
              placeholder="Note, e.g. NSIS installer"
              className="mt-2 w-full rounded-lg border border-surface-3 bg-surface-0 px-3 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-500"
            />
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