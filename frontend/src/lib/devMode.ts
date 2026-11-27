// Developer-mode toggle (localStorage-backed, per-viewer). When on, the chat
// shows a per-turn debug panel with live, content-free performance & lifecycle
// stats (latency, tokens/sec, finish reason, why it ended) to help diagnose
// streaming/execution issues. Never persisted to the backend; never sent anywhere.

import { useSyncExternalStore } from 'react'

const KEY = 'singai:devmode'

export function isDevMode(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function setDevMode(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    /* storage unavailable */
  }
}

/** Subscribe to dev-mode changes. Returns an unsubscribe fn. */
export function onDevModeChange(cb: (on: boolean) => void): () => void {
  const handler = () => cb(isDevMode())
  window.addEventListener('singai:devmode', handler)
  return () => window.removeEventListener('singai:devmode', handler)
}

/** Notify subscribers after toggling (used by the settings toggle). */
export function notifyDevMode(): void {
  window.dispatchEvent(new Event('singai:devmode'))
}

const subscribe = (cb: () => void) => onDevModeChange(() => cb())

/** Reactively read the dev-mode flag. Re-renders when the toggle changes,
 *  so a settings toggle built on this updates immediately (previously the
 *  toggle only refreshed after closing and re-opening the window). */
export function useDevMode(): boolean {
  // getSnapshot must be stable for a given value; `isDevMode` reads
  // localStorage which changes exactly when the event fires.
  return useSyncExternalStore(subscribe, isDevMode)
}