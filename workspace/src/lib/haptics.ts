import { getChatUi } from './chatUi'

type Feedback = 'tap' | 'send' | 'success' | 'error'
const pulses = { tap: 8, send: 16, success: [12, 45, 10], error: [25, 50, 25] }
let lastPulse = -Infinity

export function haptic(kind: Feedback) {
  if (!getChatUi().haptics || document.hidden) return
  const now = performance.now()
  if (now - lastPulse < 75) return
  lastPulse = now
  try {
    if ('__TAURI_INTERNALS__' in window && /android/i.test(navigator.userAgent)) {
      void import('@tauri-apps/api/core').then(({ invoke }) => invoke('workspace_haptic', { kind })).catch(() => {})
    } else {
      navigator.vibrate?.(pulses[kind])
    }
  } catch { /* Feedback must never prevent a gesture or chat action. */ }
}

export function installHaptics() {
  const tap = (event: MouseEvent) => {
    if (!event.isTrusted || event.button !== 0 || !(event.target instanceof Element)) return
    const control = event.target.closest('button,a[href],summary,select,input[type=checkbox],input[type=radio],[role=button],[role=tab],[role=menuitem],[role=menuitemradio],[role=switch]')
    if (!control || control.matches(':disabled,[aria-disabled=true]') || control.closest('[data-testid="set-haptics"]')) return
    haptic(control.matches('[aria-label="Send"],button[type=submit]') ? 'send' : 'tap')
  }
  document.addEventListener('click', tap, true)
  return () => document.removeEventListener('click', tap, true)
}
