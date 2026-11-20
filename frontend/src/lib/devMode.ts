// Developer-mode toggle (localStorage-backed, per-viewer). When on, the chat
// shows a per-turn debug panel with live, content-free performance & lifecycle
// stats (latency, tokens/sec, finish reason, why it ended) to help diagnose
// streaming/execution issues. Never persisted to the backend; never sent anywhere.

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