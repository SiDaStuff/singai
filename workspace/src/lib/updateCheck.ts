import { useSyncExternalStore } from 'react'

// One manager for the whole app. Remounting Settings or the sidebar should
// never interrupt a download or start another one.
export const HISTORY_URL = 'https://github.com/SiDaStuff/singai/releases'
const PREFERENCES_KEY = 'singai:workspace:updates:v1'
const CHECK_INTERVAL = 12 * 60 * 60 * 1000
const RETRY_INTERVAL = 30 * 60 * 1000

type Channel = 'stable' | 'beta'
type Phase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing'
type Progress = { downloaded: number; total: number | null }
type Release = { version: string; notes: string; url: string; manual: boolean }
type Preferences = { automatic: boolean; channel: Channel }
export type UpdateState = Preferences & {
  phase: Phase
  runningVersion: string
  release: Release | null
  progress: Progress | null
  error: string
  checkedAt: number
  dismissed: boolean
}
export type PrepareInstall = () => Promise<() => void>

type NativeUpdater = {
  check: (channel: Channel) => Promise<Release | null>
  download: (version: string, progress: (event: Progress) => void) => Promise<void>
  install: (version: string) => Promise<void>
}

// Selection, signature verification and installation stay behind the native
// bridge. No renderer-supplied URL is ever handed to the installer.
const native: NativeUpdater = {
  async check(channel) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<Release | null>('workspace_check_update', { channel })
  },
  async download(version, progress) {
    const [{ invoke }, { listen }] = await Promise.all([import('@tauri-apps/api/core'), import('@tauri-apps/api/event')])
    const unlisten = await listen<Progress>('workspace-update-progress', event => progress(event.payload))
    try { await invoke('workspace_download_update', { version }) }
    finally { await Promise.resolve(unlisten()).catch(() => undefined) }
  },
  async install(version) {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('workspace_install_update', { version })
  },
}

function preferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? '{}')
    return { automatic: saved.automatic !== false, channel: saved.channel === 'beta' ? 'beta' : 'stable' }
  } catch { return { automatic: true, channel: 'stable' } }
}

function failure(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.trim().slice(0, 400) || fallback
}

export class UpdateManager {
  private state: UpdateState = {
    ...preferences(), phase: 'idle', runningVersion: '', release: null, progress: null,
    error: '', checkedAt: 0, dismissed: false,
  }
  private listeners = new Set<() => void>()
  private bridge: NativeUpdater
  private nextCheck = 0

  constructor(bridge: NativeUpdater) { this.bridge = bridge }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  snapshot = () => this.state
  private set(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }
  get working() { return ['checking', 'downloading', 'installing'].includes(this.state.phase) }
  dismiss = () => this.set({ dismissed: true })

  // Check on launch and resume after sleep, even if webview timers were paused.
  start() {
    void import('@tauri-apps/api/app').then(app => app.getVersion())
      .then(runningVersion => this.set({ runningVersion })).catch(() => undefined)
    const poll = () => {
      if (navigator.onLine && !document.hidden && Date.now() >= this.nextCheck) void this.check(true)
    }
    window.setTimeout(poll, 1200)
    window.setInterval(poll, RETRY_INTERVAL)
    window.addEventListener('online', poll)
    document.addEventListener('visibilitychange', poll)
  }

  configure(patch: Partial<Preferences>) {
    if (this.working) return
    const { automatic, channel } = { ...this.state, ...patch }
    try { localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ automatic, channel })) }
    catch { this.set({ error: 'Could not save update preferences on this device.' }); return }
    if (channel !== this.state.channel) {
      // A staged beta must never be offered on the stable channel.
      this.set({ channel, checkedAt: 0, phase: 'idle', release: null, progress: null, error: '', dismissed: false })
    }
    this.set({ automatic })
    if (automatic) void this.check(true)
  }

  async check(background = false) {
    if (this.working || this.state.phase === 'ready' || (background && !this.state.automatic)) return
    const { channel, release: previous, dismissed } = this.state
    this.set({ phase: 'checking', error: '', release: null, progress: null })
    try {
      const release = await this.bridge.check(channel)
      this.nextCheck = Date.now() + CHECK_INTERVAL
      this.set({
        release, checkedAt: Date.now(), phase: release ? 'available' : 'current',
        dismissed: background && dismissed && previous?.version === release?.version,
      })
      if (release && !release.manual && this.state.automatic) await this.download()
    } catch (error) {
      this.nextCheck = Date.now() + RETRY_INTERVAL
      this.set({ phase: 'idle', error: failure(error, 'Could not check for updates. Try again later.') })
    }
  }

  async download() {
    const { phase, release } = this.state
    if (phase !== 'available' || !release || release.manual) return
    this.set({ phase: 'downloading', progress: null, error: '' })
    try {
      let last = 0
      await this.bridge.download(release.version, progress => {
        // Limit renders to ten per second even with very small native chunks.
        if (this.state.phase !== 'downloading' || this.state.release !== release || Date.now() - last < 100) return
        last = Date.now()
        this.set({ progress })
      })
      this.set({ phase: 'ready', progress: null })
    } catch (error) {
      this.nextCheck = Date.now() + RETRY_INTERVAL
      this.set({ phase: 'available', progress: null, error: failure(error, 'Download failed. Try again.') })
    }
  }

  async install(prepare: PrepareInstall) {
    const { phase, release } = this.state
    if (phase !== 'ready' || !release || release.manual) return
    this.set({ phase: 'installing', error: '' })
    // Freeze input just for the snapshot and native installer handoff.
    const root = typeof document === 'undefined' ? null : document.getElementById('root')
    if (root) root.inert = true
    let discard: (() => void) | undefined
    try {
      discard = await prepare()
      await this.bridge.install(release.version)
      // Android returns when the installer opens. If the user cancels it,
      // the next user interaction invalidates the now-stale restart snapshot.
      if (root) {
        const events = new AbortController()
        const resumed = () => { events.abort(); discard?.() }
        for (const event of ['pointerdown', 'keydown', 'input']) {
          document.addEventListener(event, resumed, { capture: true, signal: events.signal })
        }
      }
      this.set({ phase: 'ready' })
    } catch (error) {
      discard?.()
      const message = failure(error, 'Installation failed. Try again.')
      // Permission prompts and active terminals leave a valid download in
      // place. A missing or damaged file must go through verification again.
      this.set({ phase: message.startsWith('Download again') ? 'available' : 'ready', error: message })
    } finally { if (root) root.inert = false }
  }
}

export const updates = new UpdateManager(native)
export function useUpdates() { return useSyncExternalStore(updates.subscribe, updates.snapshot) }
export const canUpdate = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
