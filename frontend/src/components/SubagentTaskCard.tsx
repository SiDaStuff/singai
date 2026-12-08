import { useState } from 'react'
import { ArrowUpRight, ChevronDown, GitBranch } from 'lucide-react'
import type { ActivityStatus } from '../lib/activity'
import { Markdown } from './Markdown'

const statusLabels: Record<ActivityStatus, string> = { queued: 'Queued', active: 'Working', completed: 'Completed', failed: 'Failed', cancelled: 'Stopped' }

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
