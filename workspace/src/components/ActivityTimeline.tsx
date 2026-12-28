import { useContext, useEffect, useEffectEvent, useState } from 'react'
import { useChatUi } from '../lib/chatUi'
import { useDevMode } from '../lib/devMode'
import { ExternalLink, AlertTriangle, Ban, ChevronRight, Sparkles, Search, Globe, Terminal, Calculator, Code2, FileText, Image, Bot, Wrench, Clock3, ShieldCheck, ListChecks, BookOpen } from 'lucide-react'
import { assistantProse, streamingMarkdown } from '../lib/chatExperience'
import { selectThinkingTopic, type Activity, type ActivityGroup, type ActivityStatus, type TurnSegment } from '../lib/activity'
import { SubagentTaskCard } from './SubagentTaskCard'
import { Markdown } from './Markdown'
import { ChangeDiff } from './EditReviewBar'
import { workspaceApi, type FileChange } from '../lib/workspaceBridge'
import { changesUpdated, onChangesUpdated, reviewChange } from '../lib/editReview'
import { ActivityFold } from './ActivityFold'
import { ActivityChoices, useDisclosure } from '../lib/activityChoices'
import { activityFamily, describeSteps, emptyThinking, fmtElapsed, groupSteps, recordedDuration, running, savedSegments, setup, showSegment, type Step, type ToolStep } from '../lib/activityDisplay'

function ToolIcon({ label }: { label: string }) {
  const name = label.trim().toLowerCase()
  const Icon = activityFamily(label) === 'tasks' ? ListChecks
    : /^using .+ skill$/.test(name) ? BookOpen
    : /^(searching the web|web search|research|brows|fetch)/.test(name) ? Globe
    : /^(running:|running command|opening terminal|connecting .+ over ssh|reading terminal|sending .*terminal|typing .*terminal|pressing .*terminal|stopping terminal)/.test(name) ? Terminal
    : /^(calculat|math|unit convert|convert)/.test(name) ? Calculator
    : /^(generating image|editing image|image |inspect.*image|view.*image)/.test(name) ? Image
    : /^(assigning|delegat|agent|worker|subagent)/.test(name) ? Bot
    : /^(date|time|weather)/.test(name) ? Clock3
    : /^(permission|security|credential|review.*command)/.test(name) ? ShieldCheck
    : /^(editing|creating|deleting|writing|running code)/.test(name) ? Code2
    : /^(reading|indexing|exploring|inspecting project)/.test(name) ? FileText
    : /^(finding|searching|history|personal memory|conversation search)/.test(name) ? Search
    : Wrench
  return <Icon size={14} aria-hidden="true" data-testid="activity-tool-icon" className="shrink-0" />
}

export type FilePreview = (name: string) => (() => void) | undefined

function ToolLabel({ label }: { label: string }) {
  const match = /^(Reading|Editing|Creating|Deleting|Writing|Listing|Searching files for|Finding|Running:) (.+)$/.exec(label)
  if (!match || /^(task plan|directory|image|agent|subagent|terminal|file|artifact|document)(\s|$)/i.test(match[2])) return <>{label}</>
  return <>{match[1]} <code className="activity-arg">{match[2]}</code></>
}

export function ActivityLine({ id, label, detail, output, changeId, status, startedAt, endedAt, onClick, preview }: {
  id?: string
  label: string
  detail?: string
  output?: string
  changeId?: string
  status: ActivityStatus
  startedAt?: number
  endedAt?: number
  onClick?: () => void
  preview?: FilePreview
}) {
  const { open, toggle } = useDisclosure(id ?? label, false)
  const ui = useChatUi()
  const active = status === 'active' || status === 'queued'
  const path = /^(?:Editing|Creating|Writing|Reading) (.+)$/.exec(label)?.[1]
  const preparing = id?.startsWith('draft-')
  const view = path && !preparing && !changeId ? preview?.(path) : undefined
  const inlineCount = detail && /^[\d.,\s]+ lines?$/.test(detail)
  const elapsed = fmtElapsed(startedAt, endedAt)
  const [change, setChange] = useState<FileChange | undefined>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open || !changeId) return
    let live = true
    const refresh = () => {
      if (typeof workspaceApi.listChanges !== 'function') return
      void workspaceApi.listChanges('').then((rows) => { if (live) setChange(rows.find((c) => c.id === changeId)) }).catch((e) => { if (live) setError(String(e)) })
    }
    refresh()
    const stop = onChangesUpdated(refresh)
    return () => { live = false; stop() }
  }, [open, changeId])
  const inspectable = output !== undefined || Boolean(changeId)
  const review = async (action: 'keep' | 'revert') => {
    if (!change) return
    setBusy(true); setError('')
    try { await reviewChange(change, action) } catch (e) { setError(String(e)); changesUpdated() } finally { setBusy(false) }
  }

  const action = inspectable ? toggle : view ?? onClick
  const body = <>
    {status === 'failed' ? <AlertTriangle size={14} aria-label="Failed" /> : status === 'cancelled' ? <Ban size={14} aria-label="Stopped" /> : <ToolIcon label={label} />}
    <span className={active && ui.showTypingIndicator ? 'thinking-shimmer-text' : ''}><ToolLabel label={label} /></span>
    {inlineCount && <span className="activity-time">{detail}</span>}
    {inspectable && <ChevronRight size={12} className={open ? 'activity-chevron open' : 'activity-chevron'} />}
  </>
  return <li className="activity-step" data-status={status} data-testid={preparing ? 'tool-progress' : undefined}>
    <div className="activity-heading" data-testid={active ? 'activity-active' : undefined}>
      {action ? <button type="button" className="activity-action" aria-expanded={inspectable ? open : undefined} onClick={action}>{body}</button>
        : <span className="activity-action">{body}</span>}
      {active && <span className="sr-only" data-testid="activity-in-progress">{preparing ? 'Preparing tool call' : status === 'queued' ? 'Queued' : 'In progress'}</span>}
      {view && inspectable && <button className="activity-link" type="button" onClick={view} title={`Open ${path}`} aria-label={`Open ${path}`}><ExternalLink size={13}/></button>}
      {elapsed && <span className="activity-time" data-testid="activity-elapsed">{elapsed}</span>}
    </div>
    {detail && !inlineCount && <div className="activity-detail" title={detail}>{/^(?:Searching files|Finding)/.test(label) ? <code className="activity-arg">{detail}</code> : detail}</div>}
    {inspectable && <ActivityFold open={open}><div className="activity-result">
      {change ? <><ChangeDiff change={change}/>{change.status === 'pending' && <div className="mt-2 flex gap-3"><button disabled={busy || status === 'active'} onClick={() => void review('keep')}>Keep edit</button><button disabled={busy || status === 'active'} onClick={() => void review('revert')}>Revert edit</button></div>}</> : changeId ? <p className="text-ink-500">Edit undo is available in the original desktop session and project.</p> : null}
      {output !== undefined && <pre aria-label="Tool response" data-testid="activity-output" className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-700">{output || '(No output)'}</pre>}
      {error && <p role="alert" className="text-red-600">{error}</p>}
    </div></ActivityFold>}
  </li>
}

/** Show new checkpoints immediately. Sample a growing line at most once
 * per second, even if the provider never pauses between tokens. */
function TopicText({ topic }: { topic: string }) {
  const [visible, setVisible] = useState(topic)
  const update = useEffectEvent(() => setVisible(topic))
  const pending = visible !== topic
  useEffect(() => {
    if (!pending) return
    const timer = window.setTimeout(update, 1000)
    return () => window.clearTimeout(timer)
  }, [pending, visible])
  return visible
}

/** Only provider-designated public summaries arrive in activity.text. */
export function ThinkingLine({ activity, autoOpen }: { activity: Activity; autoOpen?: boolean }) {
  const ui = useChatUi()
  const active = activity.status === 'active' || activity.status === 'queued'
  const text = assistantProse(activity.text ?? '')
  const parts = text.slice(-2048).trim().split(/\n\s*\n/)
  const current = parts.at(-1) ?? ''
  const previous = parts.at(-2)
  const heading = previous && /^\*\*[^*]+\*\*$/.test(previous) && !current.startsWith('**') ? previous : ''
  // Freeze the last visible checkpoint on handoff. An earlier bold heading
  // should never replace the newest topic when answer text starts arriving.
  const selected = selectThinkingTopic(text)
  const topic = selected?.line
  const hasText = Boolean(text.trim())
  const { open, manual, toggle } = useDisclosure(activity.id, Boolean(active && autoOpen && hasText))
  const elapsed = fmtElapsed(activity.startedAt, activity.endedAt)
  // Render the short provider heading immediately, including on a cold load
  // while the larger Markdown bundle is still arriving.
  const title = manual === true ? '' : heading || (/^\*\*[^*]+\*\*$/.test(current) ? current : '')
  const summary = manual === true ? text : title === current ? '' : current.slice(-640)
  return <li className="activity-step" data-testid="thinking-row" data-status={activity.status}>
    <div className="activity-heading" data-testid={active ? 'activity-active' : undefined}>
      <button type="button" className="activity-action max-w-full" disabled={!hasText} onClick={toggle} aria-expanded={hasText ? open : undefined}>
        <Sparkles size={14} aria-hidden="true" />
        {topic && (active || !open) ? <>
          {active && <span className="shrink-0">Thinking · </span>}
          <span data-testid="thinking-topic" title={topic} dir="auto" aria-live={active ? 'polite' : undefined} aria-atomic="true"
            className={`min-w-0 truncate ${active && ui.showTypingIndicator ? 'thinking-shimmer-text' : ''}`}>
            {active ? <TopicText key={selected.checkpoint} topic={topic} /> : topic}
          </span>
        </> : <span className={active && ui.showTypingIndicator ? 'thinking-shimmer-text' : ''}>Thinking</span>}
        {hasText && <ChevronRight size={12} className={open ? 'activity-chevron open' : 'activity-chevron'} />}
      </button>
      {elapsed && <span className="activity-time" data-testid="thinking-elapsed">{elapsed}</span>}
    </div>
    {hasText && <ActivityFold open={open}><div className="md-thinking activity-summary" data-testid="thinking-text">
      {title && <p><strong>{title.slice(2, -2)}</strong></p>}
      {summary && <Markdown streaming={active} content={summary} />}
    </div></ActivityFold>}
  </li>
}

function StepRow({ step, autoOpen, onViewSubagent, preview }: {
  step: Step; autoOpen?: boolean; onViewSubagent?: (id: string) => void; preview?: FilePreview
}) {
  const endedAt = running(step) ? undefined : step.endedAt ?? step.startedAt
  if (step.kind === 'thinking') return <ThinkingLine activity={{ ...step, label: 'Thinking', endedAt }} autoOpen={autoOpen} />
  if (setup(step)) return <li className="activity-detail" data-testid="context-activity-background">{step.label} {step.detail}</li>
  const call = step.subagentCallId
  if (call) return <SubagentTaskCard {...step} title={step.label} endedAt={endedAt} onClick={onViewSubagent ? () => onViewSubagent(call) : undefined} />
  return <ActivityLine {...step} preview={preview} endedAt={endedAt} />
}

function StepRun({ steps, fold, autoOpen, onViewSubagent, preview }: {
  steps: Step[]; fold: boolean; autoOpen?: boolean; onViewSubagent?: (id: string) => void; preview?: FilePreview
}) {
  const choices = useContext(ActivityChoices)
  const id = `group-${steps[0].id}`
  const pinned = steps.some(step => choices?.choices.get(step.id))
  const { open, toggle } = useDisclosure(id, !fold || pinned)
  const rows = steps.map(step => <StepRow key={step.id} step={step} autoOpen={autoOpen} onViewSubagent={onViewSubagent} preview={preview} />)
  // The wrapper is stable across the transition so an open file remains open.
  return <li className={fold ? 'activity-run activity-grouped' : 'activity-run'} data-testid={fold ? 'work-summary' : undefined}>
    {fold && <button type="button" className="activity-action activity-group" aria-expanded={open} onClick={toggle}>
      <Wrench size={14} aria-hidden="true"/><span>{describeSteps(steps as ToolStep[])}</span>
      <ChevronRight size={12} className={open ? 'activity-chevron open' : 'activity-chevron'} />
    </button>}
    <ActivityFold open={!fold || open}><ul className={fold ? 'activity-nested' : ''}>{rows}</ul></ActivityFold>
  </li>
}

export function WorkingLine({ since, label = 'Thinking' }: { since?: number; label?: string }) {
  const [start] = useState(() => since ?? Date.now())
  const [, setClock] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => setClock((n) => n + 1), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const elapsed = fmtElapsed(start)
  return (
    <ul className="my-1 space-y-0.5" data-testid="working-row">
      <li className="flex items-start gap-2 py-0.5 text-[12px] leading-relaxed">
        <span className="thinking-shimmer-text" data-testid="activity-active">{label}</span>
        {elapsed && (
          <span className="shrink-0 tabular-nums text-[10px] text-ink-400" data-testid="working-elapsed">
            {elapsed}
          </span>
        )}
      </li>
    </ul>
  )
}

function TurnTiming({ segments, now, total }: { segments: TurnSegment[]; now: number; total?: number }) {
  const format = (ms: number) => `${Math.floor(ms / 1000)}s`
  let thinking = 0, work = 0, context = 0
  for (const step of segments) {
    if (step.kind === 'text' || !step.startedAt) continue
    const end = step.endedAt ?? (running(step) ? now : step.startedAt)
    const ms = Math.max(0, end - step.startedAt)
    if (step.kind === 'thinking') thinking += ms
    else if (setup(step)) context += ms
    else work += ms
  }
  const parts = [thinking >= 1000 ? `Thinking ${format(thinking)}` : '', work >= 1000 ? `Working ${format(work)}` : '', context >= 1000 ? `Setup ${format(context)}` : ''].filter(Boolean)
  if (!parts.length && total && total >= 1000) parts.push(`Elapsed ${format(total)}`)
  if (!parts.length) return null
  return <div className="mb-1 text-[10px] tabular-nums text-ink-400" aria-label="Turn timing" data-testid="turn-timing">{parts.join(' · ')}</div>
}

/** How long the stream may be silent before the "Working…" row appears (ms).
 *  Short enough that a stalled-looking turn is explained, long enough that normal
 *  token gaps never flash it. */
export const SILENCE_MS = 1500

/** Force a re-render every second while `active`, so elapsed times tick live.
 *  Without this a "Thinking · 6s" row freezes at 6s and the turn looks dead even
 *  though the model is still working. */
function useTicker(active: boolean | undefined) {
  const [now, setClock] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

interface TimelineProps {
  streaming?: boolean
  lastEventAt?: () => number
  onViewSubagent?: (id: string) => void
  autoOpenThinking?: boolean
  preview?: FilePreview
  /** The main bubble supplies a single live footer and elapsed time. */
  embedded?: boolean
  phaseEnded?: boolean
}

export function TurnTimeline({ segments, streaming, lastEventAt, onViewSubagent, autoOpenThinking, preview, embedded, phaseEnded }: TimelineProps & { segments: TurnSegment[] }) {
  const ui = useChatUi()
  const devMode = useDevMode()
  const standalone = streaming && !embedded
  const now = useTicker(standalone)
  const at = standalone ? lastEventAt?.() : undefined
  const silent = !at || now - at >= SILENCE_MS
  // In a live turn, only one status line should indicate a private pause.
  // The parent footer (or standalone WorkingLine) already handles silence.
  const visible = segments.filter(s => showSegment(s)
    && !(streaming && s.kind === 'thinking' && running(s) && emptyThinking(s))
    && (devMode || !setup(s)) && (!ui.focusMode || s.kind === 'text' || running(s) || s.status === 'failed'))
  const blocks = groupSteps(visible, !!streaming && !phaseEnded)
  const active = visible.some(s => s.kind !== 'text' && running(s))
  if (!blocks.length) return standalone ? <WorkingLine since={at} /> : null
  return <div className="activity-stream" data-testid="turn-timeline">
    {!embedded && <TurnTiming segments={visible} now={now} total={!streaming ? recordedDuration(segments) : undefined} />}
    {blocks.map((block, i) => {
      if (block.kind === 'steps') {
        return <ul key={block.id} className="activity-list" data-testid="activity-timeline">
          <StepRun {...block} autoOpen={autoOpenThinking} onViewSubagent={onViewSubagent} preview={preview} />
        </ul>
      }
      const live = streaming && i === blocks.length - 1
      return <div key={`text-${i}`} className={`md chat-prose text-ink-800 [overflow-wrap:anywhere] ${ui.largerText ? 'chat-prose-large' : ''}`}>
        <Markdown streaming={live} content={live ? streamingMarkdown(assistantProse(block.text)) : assistantProse(block.text)} />
      </div>
    })}
    {standalone && !active && silent && <WorkingLine since={at} />}
  </div>
}

export function ActivityTimeline({ groups, ...options }: TimelineProps & { groups: ActivityGroup[] }) {
  return <TurnTimeline segments={savedSegments(groups)} {...options} />
}
