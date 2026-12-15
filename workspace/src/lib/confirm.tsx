import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'

interface ConfirmOptions {
  title?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}

type ConfirmFn = (message: string, opts?: ConfirmOptions) => Promise<boolean>

const ConfirmContext = createContext<ConfirmFn | null>(null)

/** Custom in-app confirmation dialog (replaces `window.confirm`). */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{
    id: number
    message: string
    resolve: (v: boolean) => void
    opts: ConfirmOptions
  } | null>(null)

  const confirm = useCallback<ConfirmFn>((message, opts = {}) => {
    return new Promise<boolean>((resolve) => {
      setState({ id: Date.now(), message, resolve, opts })
    })
  }, [])

  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!state) return
    const previous = document.activeElement as HTMLElement | null
    cancel.current?.focus()
    return () => previous?.focus()
  }, [state])

  const close = (value: boolean) => {
    state?.resolve(value)
    setState(null)
  }

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {state && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={state.opts.title ?? 'Confirm'}
          aria-describedby="confirmation-message"
          onKeyDown={(event) => {
            if (event.key === 'Escape') close(false)
            if (event.key === 'Tab') {
              event.preventDefault()
              const buttons = event.currentTarget.querySelectorAll('button')
              buttons[event.target === buttons[0] ? 1 : 0]?.focus()
            }
          }}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-surface-3 bg-surface-1 p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            {state.opts.title && (
              <div className="mb-2 text-base font-semibold text-ink-900">{state.opts.title}</div>
            )}
            <div id="confirmation-message" className="text-sm leading-relaxed text-ink-700">{state.message}</div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                ref={cancel}
                onClick={() => close(false)}
                className="rounded-lg border border-surface-3 px-3 py-1.5 text-sm text-ink-700 hover:bg-surface-2"
              >
                {state.opts.cancelText ?? 'Cancel'}
              </button>
              <button
                onClick={() => close(true)}
                className={`rounded-lg px-3 py-1.5 text-sm font-medium text-white ${
                  state.opts.danger ? 'bg-red-700 hover:bg-red-800' : 'bg-brand-600 hover:bg-brand-700'
                }`}
              >
                {state.opts.confirmText ?? 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </ConfirmContext.Provider>
  )
}

export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext)
  if (!ctx) throw new Error('useConfirm must be used within ConfirmProvider')
  return ctx
}
