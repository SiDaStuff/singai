import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { CheckCircle2, AlertCircle, X } from 'lucide-react'

export type ToastKind = 'success' | 'error' | 'info'

export interface Toast {
  id: number
  kind: ToastKind
  message: string
}

interface ToastContextValue {
  /** Show a success toast. Returns a function to dismiss it early. */
  success: (message: string) => void
  error: (message: string) => void
  info: (message: string) => void
  dismiss: (id: number) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

/** Accessible, auto-dismissing notification system. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const nextId = useRef(1)
  const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
    const timer = timers.current.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.current.delete(id)
    }
  }, [])

  const push = useCallback(
    (kind: ToastKind, message: string): void => {
      const id = nextId.current++
      setToasts((prev) => [...prev.slice(-2), { id, kind, message }])
      const timer = setTimeout(() => dismiss(id), kind === 'error' ? 6000 : 3500)
      timers.current.set(id, timer)
    },
    [dismiss],
  )

  const success = useCallback((m: string) => push('success', m), [push])
  const error = useCallback((m: string) => push('error', m), [push])
  const info = useCallback((m: string) => push('info', m), [push])

  const value = useMemo(
    () => ({ success, error, info, dismiss }),
    [success, error, info, dismiss],
  )

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* Stacked, screen-reader-announced toast region. */}
      <div
        aria-live="polite"
        role="status"
        className="pointer-events-none fixed inset-x-0 top-4 z-[70] flex flex-col items-center gap-2 px-4"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.kind === 'error' ? 'alert' : 'status'}
            data-kind={t.kind}
            className={`animate-fade-in pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg ${
              t.kind === 'success'
                ? 'border-green-500/30 bg-surface-1 text-ink-900'
                : t.kind === 'error'
                  ? 'border-red-500/40 bg-surface-1 text-ink-900'
                  : 'border-brand-500/30 bg-surface-1 text-ink-900'
            }`}
          >
            {t.kind === 'success' ? (
              <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-green-500" />
            ) : t.kind === 'error' ? (
              <AlertCircle size={18} className="mt-0.5 shrink-0 text-red-500" />
            ) : (
              <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-brand-500" />
            )}
            <div className="min-w-0 flex-1 break-words">{t.message}</div>
            <button
              onClick={() => dismiss(t.id)}
              className="shrink-0 rounded p-0.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700"
              aria-label="Dismiss notification"
            >
              <X size={15} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used within ToastProvider')
  return ctx
}