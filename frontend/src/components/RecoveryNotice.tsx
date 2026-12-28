import { AppLink } from './AppLink'
import type { ReactNode } from 'react'
import { AlertCircle } from 'lucide-react'
import { explainError } from '../lib/recovery'

export function RecoveryNotice({ message, code, guest, onRetry, onDismiss, children }: {
  message?: string; code?: string; guest?: boolean; onRetry?: () => void; onDismiss?: () => void; children?: ReactNode
}) {
  const info = explainError(message, code, guest)
  return (
    <section role="status" aria-live="polite" className="rounded-2xl border border-surface-3 bg-surface-1 px-4 py-3 text-sm text-ink-700" data-testid="recovery-notice">
      <div className="flex items-start gap-2.5">
        <AlertCircle size={17} className="mt-0.5 shrink-0 text-ink-500" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h3 className="font-medium text-ink-900">{info.title}</h3>
          <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed">{info.explanation}</p>
        </div>
        {onDismiss && <button type="button" onClick={onDismiss} aria-label="Dismiss error" className="rounded px-2 py-1 text-xs hover:bg-surface-2">Dismiss</button>}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 [&>a]:rounded-lg [&>a]:border [&>a]:border-surface-3 [&>a]:px-3 [&>a]:py-1.5 [&>a]:text-xs [&>a]:font-medium [&>a:hover]:bg-surface-2">
        {onRetry && <button type="button" onClick={onRetry} className="rounded-lg border border-surface-3 px-3 py-1.5 text-xs font-medium hover:bg-surface-2">Try again</button>}
        {info.account && <AppLink href="/register">Create account</AppLink>}
        {(info.account || info.signIn) && <AppLink href="/login">Sign in</AppLink>}
        {info.verify && <AppLink href="/verify">Verify email</AppLink>}
        {children}
      </div>
    </section>
  )
}
