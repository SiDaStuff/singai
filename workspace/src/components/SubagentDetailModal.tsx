// SubagentDetailModal: a popup showing a named subagent's full stream / output /
// status message. Complements the collapsed subagent rows in the chat bubble.
import { X } from 'lucide-react'

export interface SubagentDetail {
  callId: string
  role: string
  status: string
  message?: string
  retryable?: boolean
  output?: string
}

export function SubagentDetailModal({ sub, onClose }: { sub: SubagentDetail; onClose: () => void }) {
  return (
    <div className="safe-overlay fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={`${sub.role} subagent`} onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-surface-3 bg-surface-1 p-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-surface-2 pb-2">
          <span className="flex-1 truncate text-sm font-semibold text-ink-900">{sub.role}</span>
          <span
            className={`rounded-full px-2 py-px text-[10px] uppercase tracking-wide ${
              sub.status === 'completed' ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
              : sub.status === 'failed' || sub.status === 'timed_out' ? 'bg-red-500/15 text-red-600 dark:text-red-400'
              : sub.status === 'running' ? 'bg-brand-500/15 text-brand-600 dark:text-brand-400'
              : 'bg-surface-2 text-ink-400'
            }`}
          >
            {sub.status}
          </span>
          <button onClick={onClose} className="rounded-lg p-1.5 text-ink-400 hover:bg-surface-2" title="Close" data-testid="subagent-close">
            <X size={18} />
          </button>
        </div>
        {sub.message && <p className="mt-2 text-[12px] text-ink-600">{sub.message}</p>}
        {sub.retryable === false && (
          <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">Non-retryable — an identical retry will be deduplicated.</p>
        )}
        {sub.output ? (
          <pre className="mt-2 max-h-[50vh] overflow-y-auto whitespace-pre-wrap rounded-lg bg-surface-0 p-3 text-[12px] leading-relaxed text-ink-800 [overflow-wrap:anywhere]">
            {sub.output}
          </pre>
        ) : (
          <p className="mt-3 text-[12px] text-ink-400">
            {sub.status === 'running'
              ? 'This subagent is still working…'
              : sub.status === 'completed'
                ? 'The subagent completed, but no output preview was available.'
                : 'No output was produced.'}
          </p>
        )}
      </div>
    </div>
  )
}