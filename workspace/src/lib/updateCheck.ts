// Workspace auto update-check (desktop only).
//
// Periodically queries the Sing AI backend's public `GET /api/releases` for the
// latest published Workspace build, compares it against the version of the app
// actually running, remembers the most recent result, and exposes an
// "update available" state the UI can surface. The check is throttled so the
// desktop app does not hit the API on every launch.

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
  /** Direct download URL for the current platform, when available. */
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
  return '0.1.2'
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

/** The running CPU architecture as a short tag (x64 / arm64 / x86 / …). */
function currentArch(): string {
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '').toLowerCase() : ''
  const p = typeof navigator !== 'undefined' ? (navigator.platform || '').toLowerCase() : ''
  if (ua.includes('arm64') || ua.includes('aarch64') || p.includes('arm64') || p.includes('aarch64')) return 'arm64'
  if (ua.includes('armv7') || ua.includes('arm')) return 'armv7'
  if (ua.includes('win64') || ua.includes('x86_64') || ua.includes('x64') || p.includes('x64') || p.includes('win64')) return 'x64'
  if (ua.includes('i686') || ua.includes('i386') || ua.includes('x86') || p.includes('i686')) return 'x86'
  return 'x64'
}

function pickPlatform(cfg: ReleasesConfig, platform: string): { url: string } {
  const row = cfg.platforms.find((p) => p.enabled && p.platform === platform)
  if (!row) return { url: '' }
  // Prefer the per-architecture link matching the running arch; fall back to the
  // default platform URL when no arch-specific link is configured.
  const arch = currentArch()
  const archRow = (row.architectures ?? []).find((a) => a.url && a.arch.toLowerCase() === arch)
  return { url: archRow?.url || row.url || '' }
}

/** Sniff the current platform from the running shell. In the Tauri webview
 *  `navigator.platform`/`userAgent` reports the host OS, so this works both in
 *  the desktop shell and in a plain browser. */
export async function currentPlatform(): Promise<string> {
  try {
    const p = typeof navigator !== 'undefined' ? (navigator.platform || '').toLowerCase() : ''
    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '').toLowerCase() : ''
    if (p.includes('win') || ua.includes('windows')) return 'windows'
    if (p.includes('mac') || ua.includes('mac os')) return 'macos'
    if (p.includes('linux') || ua.includes('linux')) return 'linux'
    if (p.includes('android') || ua.includes('android')) return 'android'
  } catch {
    /* fall through */
  }
  return 'windows'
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
 */
export function useUpdateCheck(enabled = true): { info: UpdateInfo; check: () => Promise<void> } {
  const [running, setRunning] = useState('0.1.2')
  const [info, setInfo] = useState<UpdateInfo>({
    available: false,
    latestVersion: '',
    downloadUrl: '',
    notes: '',
    runningVersion: '0.1.2',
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
      if (stored && isNewer(stored.latestVersion, rv || '0.1.2')) {
        setInfo({
          available: true,
          latestVersion: stored.latestVersion,
          downloadUrl: stored.url,
          notes: stored.notes,
          runningVersion: rv || '0.1.2',
        })
      }
      return
    }
    try {
      const cfg = await releasesApi.get()
      const latest = cfg.latest_version || ''
      const platform = await currentPlatform()
      const { url } = pickPlatform(cfg, platform)
      writeStored({ latestVersion: latest, url, notes: cfg.notes ?? '', checkedAt: Date.now() })
      if (!mounted.current) return
      const available = Boolean(latest) && isNewer(latest, rv || '0.1.2')
      setInfo({
        available,
        latestVersion: latest,
        downloadUrl: available ? url : '',
        notes: available ? (cfg.notes ?? '') : '',
        runningVersion: rv || '0.1.2',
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
    void check()
  }, [enabled, check])

  return { info, check }
}