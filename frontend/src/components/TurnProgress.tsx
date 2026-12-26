import { useEffect, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { thinkingTopic, type ActivityGroup } from '../lib/activity'
import { websitePlan, type WebsiteRequest } from '../lib/chatExperience'
import { useChatUi } from '../lib/chatUi'
import { ActivityTimeline } from './ActivityTimeline'

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

/** A single clock for the request. Only provider and tool events may change
 * the phase. Opening details keeps the individual step times available. */
export function TurnProgress({ site, groups = [], streaming, startedAt, elapsedMs, hasText, hasSite, lastEventAt, onViewSubagent, stage }: {
  site?: WebsiteRequest
  groups?: ActivityGroup[]
  streaming: boolean
  startedAt?: number
  elapsedMs?: number
  hasText?: boolean
  hasSite?: boolean
  lastEventAt?: () => number
  onViewSubagent?: (callId: string) => void
  stage?: string
}) {
  const ui = useChatUi()
  const [manual, setManual] = useState<boolean | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [streaming])
  const entries = groups.flatMap((group) => group.entries)
  const start = entries.find((entry) => entry.id === 'context-prep')?.startedAt ?? startedAt
  const visible = entries.filter((entry) => !['context', 'saving', 'request', 'capability'].includes(entry.kind))
  const active = [...visible].reverse().find((entry) => entry.status === 'active' || entry.status === 'queued')
  const hasDetails = visible.length > 0 && (!ui.focusMode || !!active)
  const open = hasDetails && (manual ?? ui.autoOpenThinking)
  const latest = lastEventAt?.() ?? start ?? now
  const quiet = streaming && latest > 0 && now - latest >= 12_000
  const timing = streaming && start ? elapsed(now - start) : elapsedMs != null ? elapsed(elapsedMs) : ''
  if (!streaming && (!hasDetails && !hasSite || ui.focusMode)) return null

  // Only expose deliberate short summary headings. Unstructured thinking can
  // contain incomplete sentences, implementation details or third-person notes.
  const heading = active?.kind === 'thinking' ? active.text?.trim().split(/\n\s*\n/).at(-1) : ''
  const topic = !site && heading && /^\*\*[^*\n]{3,90}\*\*$/.test(heading) && !/\b(?:user|let me|I need|I should|system prompt)\b/i.test(heading) ? thinkingTopic(heading) : undefined
  const progress = active && active.kind !== 'thinking' ? active.label : undefined
  const phase = stage && /^(?:Writing the website|Updating the website|Retrying|Compacting task context|Reviewing the answer|Verifying the answer)$/.test(stage) ? stage : undefined
  const status = !streaming
    ? hasSite ? 'Website saved' : 'Activity'
    : progress ?? (hasSite ? 'Website saved · Finishing the reply' : phase ?? topic ?? (
      hasText ? 'Writing the reply' : site ? site.edit ? 'Updating your website' : active ? 'Planning the page' : 'Preparing your website' : 'Preparing a reply'
    ))
  const row = <>
    {streaming && ui.showTypingIndicator && <span className="turn-dot" aria-hidden="true" />}
    <span className="min-w-0 truncate" data-testid={topic ? 'thinking-topic' : undefined}>{status}</span>
    {timing && <span className="shrink-0 tabular-nums text-ink-500" aria-live="off" data-testid="turn-elapsed">{timing}</span>}
    {hasDetails && <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />}
  </>
  return (
    <div className="turn-progress mb-2 min-w-0" data-testid="turn-progress">
      {streaming && site && !hasText && !hasSite && <p className="chat-prose mb-2 text-ink-800" data-testid="website-plan">{websitePlan(site)}</p>}
      {hasDetails ? <button type="button" aria-expanded={open} onClick={() => setManual(!open)} className="turn-status hover:text-ink-900">{row}</button>
        : <div className="turn-status" role="status">{row}</div>}
      {quiet && <p className="mt-1 text-xs text-ink-500">Waiting for the next update{site ? ' on your site' : ''}.{ui.queueWhileBusy && ' You can keep typing.'}</p>}
      {open && <div className="mt-2 border-l border-surface-3 pl-3"><ActivityTimeline groups={groups} onViewSubagent={onViewSubagent} autoOpenThinking={ui.autoOpenThinking} /></div>}
    </div>
  )
}
