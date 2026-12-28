// Download page (`/download`): a public, styled page listing the current
// Workspace desktop app builds per platform, reading metadata served by the
// backend (`GET /api/releases`). Designed to convert: a hero banner, platform
// cards with icons + direct installer links, and a "check for updates" note.
import { useEffect, useState } from 'react'
import { AppLink } from '../components/AppLink'
import {
  Download,
  Monitor,
  Apple,
  Smartphone,
  Package,
  LifeBuoy,
  Check,
  FileCode2,
  Loader2,
} from 'lucide-react'
import { releasesApi, type ReleasesConfig } from '../lib/api'
import { SingAIMark } from '../components/SingAILogo'

function PlatformIcon({ platform }: { platform: string }) {
  switch (platform) {
    case 'windows': return <Monitor size={26} className="text-brand-600 dark:text-brand-400" />
    case 'macos': return <Apple size={26} className="text-ink-800 dark:text-ink-200" />
    case 'linux': return <Package size={26} className="text-amber-600 dark:text-amber-400" />
    case 'android': return <Smartphone size={26} className="text-emerald-600 dark:text-emerald-400" />
    default: return <Download size={26} className="text-ink-500" />
  }
}

const ICON_LABEL: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
}

export function DownloadPage() {
  const [cfg, setCfg] = useState<ReleasesConfig | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    releasesApi
      .get()
      .then((c) => { if (live) setCfg(c) })
      .catch((e) => { if (live) setError(String(e instanceof Error ? e.message : e)) })
    return () => { live = false }
  }, [])

  // A platform is "published" when enabled AND it has at least one usable link
  // (a per-arch URL or the default URL). Blank platforms are hidden.
  const published = cfg?.platforms?.filter(
    (p) => p.enabled && (p.url || (p.architectures ?? []).some((a) => a.url)),
  )
  const hasBuilds = !!published?.length
  const latest = cfg?.latest_version || ''

  return (
    <div className="min-h-full bg-surface-0">
      <header className="border-b border-surface-2 px-6 py-4">
        <div className="mx-auto flex max-w-4xl items-center gap-3">
          <AppLink href="/home" className="flex items-center gap-3">
            <SingAIMark size={26} variant="idle" />
            <div>
              <div className="text-sm font-semibold text-ink-900">Workspace</div>
              <div className="text-xs text-ink-500">Desktop coding environment</div>
            </div>
          </AppLink>
          <div className="ml-auto flex items-center gap-3">
            <AppLink href="/home" className="text-sm font-medium text-ink-600 transition-colors hover:text-ink-900">Home</AppLink>
            <AppLink
              href="/login"
              className="rounded-lg bg-brand-600 px-3.5 py-1.5 text-sm font-medium text-white transition-colors hover:bg-brand-500"
            >
              Sign in
            </AppLink>
          </div>
        </div>
      </header>

      {/* Hero banner */}
      <section className="bg-gradient-to-b from-brand-600/10 via-transparent to-transparent">
        <div className="mx-auto max-w-4xl px-6 pt-14 pb-8 text-center">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-brand-500/30 bg-brand-500/10 px-3 py-1 text-[12px] font-medium text-brand-700 dark:text-brand-300">
            <FileCode2 size={13} />
            {latest ? `Latest release v${latest}` : 'App downloads'}
          </span>
          <h1 className="mt-4 text-3xl sm:text-4xl font-semibold tracking-tight text-ink-900">
            Get Workspace on your device
          </h1>
          <p className="mx-auto mt-3 max-w-xl text-[15px] leading-relaxed text-ink-500">
            A private, local-first coding assistant by Sing Developments. Pick your
            platform below to grab the latest installer, or open it directly from
            your browser.
          </p>
        </div>
      </section>

      {error && (
        <div className="mx-auto max-w-2xl px-6">
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">
            Couldn't load download links: {error}
          </div>
        </div>
      )}

      {/* Platform cards */}
      <main className="mx-auto max-w-4xl px-6 pb-10">
        {hasBuilds ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {published!.map((p) => {
              const archs = (p.architectures ?? []).filter((a) => a.url)
              return (
                <div
                  key={p.platform}
                  className="flex flex-col gap-3 rounded-xl border border-surface-2 bg-surface-1 p-5 transition-all hover:border-brand-500/40 hover:bg-surface-2/80 hover:shadow-sm"
                >
                  <div className="flex items-center gap-4">
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-surface-0 ring-1 ring-surface-3">
                      <PlatformIcon platform={p.platform} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2 font-medium text-ink-900">
                        {p.label || ICON_LABEL[p.platform] || p.platform}
                        {p.version && (
                          <span className="rounded-full bg-surface-3 px-2 py-0.5 text-[11px] font-medium text-ink-600">
                            v{p.version}
                          </span>
                        )}
                      </span>
                      {p.note && <span className="mt-0.5 block text-[12.5px] text-ink-500">{p.note}</span>}
                    </span>
                  </div>

                  {/* Per-architecture download buttons (or the single default link). */}
                  <div className="flex flex-wrap gap-2">
                    {archs.length > 0 ? (
                      archs.map((a) => (
                        <a
                          key={a.arch}
                          href={a.url}
                          target="_blank"
                          rel="noreferrer"
                          title={a.note || `Download for ${a.arch}`}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-[12.5px] font-medium text-white shadow-sm transition-colors hover:bg-brand-500"
                        >
                          <Download size={13} />
                          {a.arch}
                        </a>
                      ))
                    ) : (
                      <a
                        href={p.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-[12.5px] font-medium text-white shadow-sm transition-colors hover:bg-brand-500"
                      >
                        <Download size={13} />
                        Download
                      </a>
                    )}
                  </div>
                </div>
              )
            })}
            <AppLink
              href="/support"
              className="group flex items-center justify-center gap-3 rounded-xl border border-dashed border-surface-3 p-5 text-sm text-ink-600 transition-colors hover:border-brand-500/40 hover:text-brand-600"
            >
              <LifeBuoy size={18} />
              Something not listed? Visit Support
            </AppLink>
          </div>
        ) : !cfg && !error ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-ink-500">
            <Loader2 size={16} className="animate-spin" />
            Loading downloads…
          </div>
        ) : (
          <div className="mx-auto max-w-lg rounded-xl border border-surface-2 bg-surface-1 p-6 text-center">
            <Check size={28} className="mx-auto text-emerald-600" />
            <h2 className="mt-3 font-semibold text-ink-900">Downloads are being prepared</h2>
            <p className="mt-1.5 text-sm text-ink-500">
              Check back soon. Release installers will appear here as soon as they're published.
            </p>
          </div>
        )}

        {cfg?.notes && (
          <section className="mt-10 rounded-xl border border-surface-2 bg-surface-1 p-5">
            <h2 className="text-sm font-semibold text-ink-900">Release notes</h2>
            <p className="mt-2 whitespace-pre-wrap text-[13.5px] leading-relaxed text-ink-600">{cfg.notes}</p>
          </section>
        )}

        <section className="mt-10 space-y-1.5 text-[13px] leading-relaxed text-ink-600">
          <p className="font-medium text-ink-800">How updates work</p>
          <p>On supported desktop builds, Workspace can download updates in the background.
            Choose “Restart to update” when you’re ready. Android may ask you to approve installation.</p>
          <p className="text-ink-500">
            If your version only shows a download link, run the latest installer above once to upgrade in place.
          </p>
        </section>
      </main>

      <footer className="border-t border-surface-2 px-6 py-4 text-center text-xs text-ink-500">
        Workspace · Desktop coding environment · by Sing Developments ·{' '}
        <AppLink href="/terms" className="text-brand-600 hover:underline">Terms</AppLink> ·{' '}
        <AppLink href="/privacy" className="text-brand-600 hover:underline">Privacy</AppLink>
      </footer>
    </div>
  )
}
