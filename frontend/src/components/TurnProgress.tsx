import { useEffect, useMemo, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ActivityGroup, TurnSegment } from '../lib/activity'
import { emptyThinking, recordedDuration, running, savedSegments, setup, showSegment, type Step } from '../lib/activityDisplay'
import { requestContext } from '../lib/chatExperience'
import { useChatUi } from '../lib/chatUi'
import { SILENCE_MS, TurnTimeline, type FilePreview } from './ActivityTimeline'
import { ActivityFold } from './ActivityFold'
import { ActivityChoices, useActivityChoices } from '../lib/activityChoices'

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

/** One clock for this turn. During generation the timeline follows the stream.
 * Once settled, narration and activity fold together above the canonical reply. */
export function TurnProgress({ groups = [], segments, streaming, startedAt, elapsedMs, onViewSubagent, stage, currentTask, request, lastEventAt, rate, answer, preview, commentary, interrupted, detailed, children }: {
  groups?: ActivityGroup[]
  segments?: TurnSegment[]
  streaming: boolean
  startedAt?: number
  elapsedMs?: number
  onViewSubagent?: (callId: string) => void
  stage?: string
  currentTask?: string
  request?: string
  lastEventAt?: () => number
  rate?: number
  answer?: string
  preview?: FilePreview
  commentary?: Array<{ before: string; text: string }>
  interrupted?: boolean
  detailed?: boolean
  children?: React.ReactNode
}) {
  const ui = useChatUi()
  const choices = useActivityChoices()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [streaming])
  const trace = useMemo(() => segments?.length ? segments : savedSegments(groups, commentary), [segments, groups, commentary])
  const source = useMemo(() => trace.filter(showSegment), [trace])
  const start = source.find(s => s.kind === 'activity' && s.id === 'context-prep')
  const clock = start && start.kind !== 'text' ? start.startedAt : startedAt
  const steps = source.filter((s): s is Step => s.kind !== 'text' && !setup(s))
  const active = steps.filter(running)
  const failed = steps.filter(s => s.status === 'failed').length
  const stopped = interrupted || steps.some(s => s.status === 'cancelled' || (!streaming && running(s)))
  const last = source.at(-1)
  const streamingText = last?.kind === 'text' && streaming
  const showDetails = steps.length > 0 && (!ui.focusMode || failed > 0 || streaming)
  const pinned = [...choices.choices.values()].some(Boolean)
  const expanded = choices.choices.get('turn') ?? (!!detailed || pinned)
  const visible = !!(streaming || (showDetails && expanded))
  const duration = streaming ? (clock ? now - clock : elapsedMs) : elapsedMs ?? recordedDuration(trace)
  const timing = duration != null ? elapsed(duration) : ''
  const phase = stage && /^(?:Retrying|Compacting task context|Reviewing the answer|Verifying the answer)$/.test(stage) ? stage : undefined
  const agents = active.filter(s => s.kind === 'activity' && s.subagentCallId).length
  const onlyThinking = streaming && active.length === 1 && emptyThinking(active[0])
  // An explicit reasoning signal with turn context can be shown immediately.
  // For silent tool handoffs wait through short gaps to avoid flashing a row.
  const lastEvent = lastEventAt?.() ?? (last?.kind === 'text' ? undefined : last?.endedAt ?? last?.startedAt)
  const quiet = !!lastEvent && now - lastEvent >= SILENCE_MS
  const hasWork = steps.length > (onlyThinking ? 1 : 0)
  const waiting = (onlyThinking && (request !== undefined || !!currentTask)) || quiet || (!streamingText && (!hasWork || !lastEvent))
  const status = agents ? `${agents} ${agents === 1 ? 'agent' : 'agents'} running`
    : active.length && !onlyThinking ? undefined : phase ?? (waiting ? 'Thinking' : undefined)
  // The footer is transient. Distinguish the user's request and confirmed
  // tool activity from the provider's live public summary in the timeline.
  const task = currentTask?.trim()
  const previous = steps[steps.length - (onlyThinking ? 2 : 1)]
  const excerpt = status === 'Thinking' ? requestContext(request) : undefined
  const context = status !== 'Thinking' ? undefined
    : task ? `Task · ${task}`
    : previous?.kind === 'activity' && previous.status === 'completed' && !/^Running:/.test(previous.label)
      ? `Last step · ${previous.label.slice(0, 96)}`
    : excerpt ? `Request · ${excerpt}` : request !== undefined ? 'Current request' : undefined
  const showRate = ui.showGenerationSpeed && rate != null
  const summary = `${stopped ? 'Stopped after ' : failed ? '' : 'Completed '}${steps.length} ${steps.length === 1 ? 'step' : 'steps'}${timing ? ' in ' + timing : ''}${failed ? ' · ' + failed + ' failed' : ''}`
  // The bubble renders only the last text after a reasoning boundary. Keep
  // the earlier prose even when the boundary itself has no public summary.
  const separated = steps.length > 0 || trace.length !== source.length
  const history = !separated ? (detailed ? source.filter(s => s.kind !== 'text') : [])
    : last?.kind === 'text' && last.text === answer ? source.slice(0, -1) : source
  return <ActivityChoices.Provider value={choices}>
    <div className="turn-progress min-w-0" data-testid={streaming || showDetails ? 'turn-progress' : undefined}>
      {!streaming && showDetails && <button type="button" data-testid="turn-summary" aria-expanded={!!expanded}
        onClick={() => choices.choose('turn', !expanded)} className="turn-status activity-disclosure">
        <ChevronRight size={14} aria-hidden="true" className={expanded ? 'activity-chevron open' : 'activity-chevron'}/>
        <span>{summary}</span>
      </button>}
      <ActivityFold open={visible}>
        <TurnTimeline segments={history} streaming={streaming} phaseEnded={!!(streamingText || (onlyThinking && waiting))} embedded onViewSubagent={onViewSubagent} autoOpenThinking={ui.autoOpenThinking} preview={preview} />
      </ActivityFold>
      {children}
      {streaming && (status || showRate) && <div className="turn-status activity-footer" role="status" data-testid="turn-footer">
        {status && <span className={ui.showTypingIndicator ? 'thinking-shimmer-text' : ''}>{status}</span>}
        {context && <span className="min-w-0 truncate" dir="auto" data-testid={task ? "thinking-task" : "thinking-context"} title={context}>{context}</span>}
        {timing && <span className="activity-time" aria-live="off" data-testid="turn-elapsed">{timing}</span>}
        {showRate && <span className="activity-time" aria-live="off" title="Last model pass, including startup time">{rate < 1 ? '<1' : Math.round(rate)} tok/s</span>}
      </div>}
    </div>
  </ActivityChoices.Provider>
}
