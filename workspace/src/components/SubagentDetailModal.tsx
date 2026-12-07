// Main-agent assignments, persisted result previews and a responsive task inspector.
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, ChevronDown, GitBranch, X } from 'lucide-react'
import type { ActivityStatus } from '../lib/activity'
import { Markdown } from './Markdown'

export interface SubagentDetail {
  callId: string
  role: string
  status: string
  message?: string
  retryable?: boolean
  output?: string
}

const statusLabels: Record<string, string> = { queued: 'Queued', active: 'Working', running: 'Working', completed: 'Completed', failed: 'Failed', timed_out: 'Timed out', cancelled: 'Stopped' }

export function SubagentTaskCard({ title, detail, output, status, startedAt, endedAt, onClick }: {
  title: string; detail?: string; output?: string; status: ActivityStatus; startedAt?: number; endedAt?: number; onClick?: () => void
}) {
  const [open, setOpen] = useState(false)
  const seconds = startedAt === undefined ? undefined : Math.max(0, Math.round(((endedAt ?? Date.now()) - startedAt) / 1000))
  const elapsed = seconds === undefined ? '' : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return <li className="my-2 min-w-0 list-none rounded-xl border border-surface-3 bg-surface-1" data-testid="agent-task-card" data-status={status}>
    <button type="button" onClick={() => onClick ? onClick() : setOpen(!open)} aria-expanded={onClick ? undefined : open}
      className="flex min-h-12 w-full items-start gap-3 rounded-xl p-3 text-left hover:bg-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500">
      <span className="mt-0.5 rounded-lg bg-surface-2 p-2 text-ink-500"><GitBranch size={16} aria-hidden="true" /></span>
      <span className="min-w-0 flex-1">
        <span className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-500"><span>Assigned by main agent</span><span className={status === 'failed' ? 'text-red-600' : status === 'completed' ? 'text-emerald-600' : ''}>{(status === 'active' || status === 'queued') && <span aria-hidden="true" className="mr-1.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current motion-reduce:animate-none" />}{statusLabels[status]}</span></span>
        <span className="block text-sm font-medium text-ink-900 [overflow-wrap:anywhere]">{title.replace(/^Delegating to /, '')}</span>
        {detail && <span className="mt-1 block text-xs text-ink-500 [overflow-wrap:anywhere]">{detail}</span>}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-2 text-ink-400"><ArrowUpRight size={15} aria-hidden="true" />{elapsed && <span className="text-[10px] tabular-nums">{elapsed}</span>}</span>
    </button>
    {output !== undefined && <div className="border-t border-surface-3 px-3">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-12 w-full items-center justify-between gap-2 text-left text-xs font-medium text-ink-600">{open ? 'Hide result' : 'View result preview'}<ChevronDown size={14} className={open ? 'rotate-180' : ''} aria-hidden="true" /></button>
      {open && <div className="md pb-3 text-sm text-ink-700 [overflow-wrap:anywhere]" data-testid="agent-task-result"><Markdown content={output || 'No written result was returned.'} /></div>}
    </div>}
    {open && output === undefined && <p className="px-3 pb-3 text-xs text-ink-500">{status === 'active' || status === 'queued' ? 'The agent is working on this assignment.' : 'No written result was recorded.'}</p>}
  </li>
}

export function SubagentDetailModal({ sub, onClose }: { sub: SubagentDetail; onClose: () => void }) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  useEffect(() => { close.current = onClose }, [onClose])
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    panel.current?.focus()
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); return }
      if (event.key !== 'Tab') return
      const items = Array.from(panel.current?.querySelectorAll<HTMLElement>('button, a[href], [tabindex="0"]') ?? []).filter((element) => !element.matches(':disabled'))
      const first = items[0], last = items[items.length - 1]
      if (!first) { event.preventDefault(); panel.current?.focus(); return }
      if (!panel.current?.contains(document.activeElement) || document.activeElement === panel.current || (event.shiftKey && document.activeElement === first)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', keydown)
    return () => { document.removeEventListener('keydown', keydown); document.body.style.overflow = overflow; if (previous?.isConnected) previous.focus({ preventScroll: true }) }
  }, [])
  return createPortal(
    <div className="fixed inset-0 z-[60] flex justify-end bg-black/50" onClick={onClose}>
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} className="flex h-full w-full min-w-0 flex-col bg-surface-0 shadow-xl outline-none sm:max-w-xl sm:border-l sm:border-surface-3" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', paddingLeft: 'env(safe-area-inset-left, 0px)', paddingRight: 'env(safe-area-inset-right, 0px)' }} onClick={(e) => e.stopPropagation()}>
        <div className="flex shrink-0 items-center gap-2 border-b border-surface-3 px-4 py-2">
          <h2 id={`${id}-title`} className="flex-1 text-sm font-semibold text-ink-900">Agent task</h2>
          <span
            className={`rounded-full px-2 py-px text-[10px] uppercase tracking-wide ${
              sub.status === 'completed' ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
              : sub.status === 'failed' || sub.status === 'timed_out' ? 'bg-red-500/15 text-red-600 dark:text-red-400'
              : sub.status === 'running' ? 'bg-brand-500/15 text-brand-600 dark:text-brand-400'
              : 'bg-surface-2 text-ink-400'
            }`}
          >
            {statusLabels[sub.status] ?? 'Status unavailable'}
          </span>
          <button type="button" onClick={onClose} aria-label="Close task details" className="flex h-12 w-12 items-center justify-center rounded-xl text-ink-400 hover:bg-surface-2" data-testid="subagent-close">
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6">
        <p className="mb-3 text-xs text-ink-500">Assigned and coordinated by the main agent</p>
        <h3 className="text-lg font-semibold text-ink-900 [overflow-wrap:anywhere]">{sub.role || 'Agent assignment'}</h3>
        {sub.message && <p className="mt-2 text-sm text-ink-600 [overflow-wrap:anywhere]">{sub.message}</p>}

        {sub.output ? (
          <div className="md mt-5 border-t border-surface-3 pt-5 text-sm text-ink-700 [overflow-wrap:anywhere]">
            <h3 className="mb-3 text-sm font-semibold">Result preview</h3><Markdown content={sub.output} />
          </div>
        ) : (
          <p className="mt-3 text-[12px] text-ink-400">
            {sub.status === 'running' || sub.status === 'queued'
              ? 'This subagent is still working…'
              : sub.status === 'completed'
                ? 'The subagent completed, but no output preview was available.'
                : 'No output was produced.'}
          </p>
        )}
        </div>
      </div>
    </div>, document.body
  )
}