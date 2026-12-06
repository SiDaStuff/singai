// Workspace auto update-check (desktop only).
//
// Periodically queries the Sing AI backend's public `GET /api/releases` for the
// latest published Workspace build, compares it against the version of the app
// actually running, remembers the most recent result, and exposes an
// "update available" state the UI can surface. The check is throttled so the
// desktop app does not hit the API on every launch.
//
// Download resolution deliberately does NOT sniff the OS/architecture
// (navigator.platform / userAgent). Instead the installer link is matched by
// VERSION: the row whose `version` equals the version being downloaded — the
// new version when an update exists, otherwise the running build's own version
// ("download the same version as the current build").

import { useCallback, useEffect, useRef, useState } from 'react'
import { releasesApi, type ReleasesConfig } from './api'

/** How long to remember the last check (ms) before re-checking. */
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000 // 12 hours

const STORE_KEY = 'singai:workspace:update'
const RUNNING_VERSION_KEY = 'singai:workspace:version'

export interface UpdateInfo {
  /** True when a newer published version exists than the one running. */
  available: boolean
  /** The latest published version string (from the server), if published. */
  latestVersion: string
  /** Direct download URL for the version being offered (no OS detection). */
  downloadUrl: string
  /** Release notes, when published. */
  notes: string
  /** The version string of the app that is currently running. */
  runningVersion: string
}

interface StoredResult {
  latestVersion: string
  url: string
  notes: string
  checkedAt: number
}

/** The version string baked into the currently running build. In a Tauri shell
 *  we read the real value via `@tauri-apps/api`; in any non-Tauri context (and
 *  as a safe fallback) we use the app's declared version. */
export async function runningVersion(): Promise<string> {
  try {
    const { getVersion } = await import('@tauri-apps/api/app')
    const v = await getVersion()
    if (v) {
      if (typeof localStorage !== 'undefined') localStorage.setItem(RUNNING_VERSION_KEY, v)
      return v
    }
  } catch {
    /* not in a Tauri shell — fall through to the declared version */
  }
  if (typeof localStorage !== 'undefined') {
    const cached = localStorage.getItem(RUNNING_VERSION_KEY)
    if (cached) return cached
  }
  // Mirrored from package.json / tauri.conf.json. Keep in sync on bump.
  return '0.1.3'
}

function readStored(): StoredResult | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(STORE_KEY)
    return raw ? (JSON.parse(raw) as StoredResult) : null
  } catch {
    return null
  }
}

function writeStored(s: StoredResult): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(s))
  } catch {
    /* ignore storage errors */
  }
}

/** Simple dotted-numeric version comparison ("0.9" < "0.10.2"). Non-numeric
 *  segments fall back to string comparison for that segment. */
export function isNewer(newer: string, current: string): boolean {
  const a = String(newer).split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s))
  const b = String(current).split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s))
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av === bv) continue
    if (typeof av === 'number' && typeof bv === 'number') return av > bv
    return String(av) > String(bv)
  }
  return false
}

/** Resolve the download URL for a specific app version from the release
 *  metadata, WITHOUT detecting the OS/architecture. The first enabled platform
 *  row whose `version` matches the requested version wins; its direct URL is
 *  used (falling back to the first usable per-architecture link). When no row
 *  is versioned for the requested version, the first enabled platform row with
 *  any usable link is used so a single-row release config still works. */
export function pickReleaseByVersion(cfg: ReleasesConfig, version: string): { url: string } {
  const usable = (row: { url?: string; architectures?: Array<{ url?: string }> }): string =>
    row.url?.trim() || row.architectures?.find((a) => a.url?.trim())?.url?.trim() || ''
  const row = cfg.platforms.find(
    (p) => p.enabled && p.version.trim() === version.trim() && usable(p),
  )
  if (row) return { url: usable(row) }
  // Fallback: any enabled row with a usable link (covers configs where the
  // admin publishes a single build without per-row version strings).
  const any = cfg.platforms.find((p) => p.enabled && usable(p))
  return { url: any ? usable(any) : '' }
}

function shouldRecheck(stored: StoredResult | null): boolean {
  if (!stored) return true
  return Date.now() - stored.checkedAt >= CHECK_INTERVAL_MS
}

/**
 * React hook: does an update exist for the running build? Returns a stable
 * `UpdateInfo` plus a manual `check()` to force an immediate re-check.
 *
 * `enabled` can be false to skip the network call until the user is signed in
 * or the shell is ready. The hook never throws; network failures are swallowed
 * and simply report "no update".
 *
 * The download URL is matched by VERSION (never OS detection): when a newer
 * version exists it resolves to that newer version's installer; otherwise it
 * resolves to the release row for the running build itself.
 */
export function useUpdateCheck(enabled = true): { info: UpdateInfo; check: () => Promise<void> } {
  const [running, setRunning] = useState('0.1.3')
  const [info, setInfo] = useState<UpdateInfo>({
    available: false,
    latestVersion: '',
    downloadUrl: '',
    notes: '',
    runningVersion: '0.1.3',
  })
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    void runningVersion().then((v) => {
      if (!mounted.current) return
      setRunning(v)
      setInfo((prev) => ({ ...prev, runningVersion: v }))
    })
    return () => { mounted.current = false }
  }, [])

  const check = useCallback(async () => {
    const rv = running
    const stored = readStored()
    // If a recent stored result says an update is available (and the app's
    // running version hasn't changed since), surface it immediately rather than
    // re-fetching — we only want a network round-trip when needed.
    if (!shouldRecheck(stored)) {
      if (stored && isNewer(stored.latestVersion, rv || '0.1.3')) {
        setInfo({
          available: true,
          latestVersion: stored.latestVersion,
          downloadUrl: stored.url,
          notes: stored.notes,
          runningVersion: rv || '0.1.3',
        })
      }
      return
    }
    try {
      const cfg = await releasesApi.get()
      const latest = cfg.latest_version || ''
      // Resolve the installer by VERSION — no OS/architecture detection. When a
      // newer version is published, download that version; otherwise the same
      // version as the current build.
      const targetVersion = latest && isNewer(latest, rv || '0.1.3') ? latest : rv || '0.1.3'
      const { url } = pickReleaseByVersion(cfg, targetVersion)
      writeStored({ latestVersion: latest, url, notes: cfg.notes ?? '', checkedAt: Date.now() })
      if (!mounted.current) return
      const available = Boolean(latest) && isNewer(latest, rv || '0.1.3')
      setInfo({
        available,
        latestVersion: latest,
        downloadUrl: available ? url : '',
        notes: available ? (cfg.notes ?? '') : '',
        runningVersion: rv || '0.1.3',
      })
    } catch {
      // Network/other failure: stay quiet; the next call re-checks.
      if (mounted.current) {
        setInfo((prev) => ({ ...prev, available: false, downloadUrl: '' }))
      }
    }
  }, [running])

  useEffect(() => {
    if (!enabled) return
    // Defer the update check to the browser's idle window so the network
    // round-trip and the lazy `@tauri-apps/api/app` import never contend with
    // first paint. Fall back to a short timeout where requestIdleCallback is
    // unavailable (older webviews). `globalThis` avoids TS narrowing `window`
    // to `never` when probing for requestIdleCallback.
    let scheduled = false
    const run = () => void check()
    const g = globalThis as {
      requestIdleCallback?: (cb: () => void) => number
      cancelIdleCallback?: (id: number) => void
      setTimeout: (cb: () => void, ms: number) => number
      clearTimeout: (id: number) => void
    }
    const idle = g.requestIdleCallback
      ? g.requestIdleCallback(run)
      : g.setTimeout(run, 1200)
    scheduled = typeof idle === 'number'
    return () => {
      if (!scheduled) return
      if (g.cancelIdleCallback) g.cancelIdleCallback(idle)
      else g.clearTimeout(idle)
    }
  }, [enabled, check])

  return { info, check }
}
