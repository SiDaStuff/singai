import { fmtElapsed } from '../lib/activityDisplay'
import { ArrowUpRight, ChevronRight, GitBranch } from 'lucide-react'
import type { ActivityStatus } from '../lib/activity'
import { useChatUi } from '../lib/chatUi'
import { ActivityFold } from './ActivityFold'
import { useDisclosure } from '../lib/activityChoices'
import { Markdown } from './Markdown'

const statusLabels: Record<ActivityStatus, string> = { queued: 'Queued', active: 'Working', completed: 'Completed', failed: 'Failed', cancelled: 'Stopped' }

export function SubagentTaskCard({ id, title, detail, output, status, startedAt, endedAt, onClick, modelLabel }: {
  id?: string; title: string; detail?: string; output?: string; status: ActivityStatus; startedAt?: number; endedAt?: number; onClick?: () => void; modelLabel?: string
}) {
  const active = status === 'active' || status === 'queued'
  const { open, toggle } = useDisclosure(id ?? title, active && !!detail)
  const { showTypingIndicator } = useChatUi()
  const elapsed = fmtElapsed(startedAt, endedAt)
  return <li className="activity-step" data-testid="agent-task-card" data-status={status}>
    <div className="activity-heading agent-task-heading">
      <button type="button" className="activity-action agent-task-title" title={title} aria-expanded={onClick ? undefined : open} onClick={onClick ?? toggle}>
        <GitBranch size={14} aria-hidden="true" />
        <span className="min-w-0 truncate font-medium">{title.replace(/^Delegating to /, '')}</span>
        {onClick && <ArrowUpRight size={12} aria-hidden="true"/>}
      </button>
      {modelLabel && <span className="activity-model agent-task-model" title={modelLabel}>{modelLabel}</span>}
      <span className={'agent-task-status ' + (active && showTypingIndicator ? 'thinking-shimmer-text' : '')}>{statusLabels[status]}</span>
      {elapsed && <span className="activity-time">{elapsed}</span>}
      {onClick && (detail || output) && <button type="button" className="activity-link" aria-label={open ? 'Hide preview' : output ? 'View result preview' : 'View current operation'} aria-expanded={open} onClick={toggle}>
        <ChevronRight size={13} className={open ? 'activity-chevron open' : 'activity-chevron'}/>
      </button>}
    </div>
    <ActivityFold open={open}>
      {detail && <p className="activity-detail">{detail}</p>}
      {output !== undefined && <div className="md activity-summary" data-testid="agent-task-result"><Markdown content={output || 'No written result was returned.'} /></div>}
    </ActivityFold>
  </li>
}
