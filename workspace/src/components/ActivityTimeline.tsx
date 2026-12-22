// ActivityTimeline: the inline, in-flow narrative of what an assistant response
// is doing — Copilot-chat style. It is NOT a boxed panel: each step is a plain
// line in the conversation flow, directly above the answer text.
//
// What the user sees, in order, as it happens:
//   * "Thinking"                    — the model is reasoning (live elapsed time)
//   * "Searching the web for X"     — a real tool call, named in plain language
//   * "Reading index.html"          — a real document read
//   * "Creating a subagent"         — a real delegation
//   * "Thinking"                    — reasoning again after the tool (the earlier
//                                     thinking line is settled, not repeated)
//
// Context preparation is shown and timed because it can take long enough to
// make a new turn feel stalled. Request/save/capability plumbing stays hidden.
//
// When the turn completes the lines stay as a quiet record above the answer.
// Long completed tool runs fold into an expandable work summary; failures keep
// their red row (an error must never disappear).
//
// Design goals: real status transitions only (never fabricated progress), real
// elapsed times, never exposes chain-of-thought or prompts.

import { useEffect, useState } from 'react'
import { useChatUi } from '../lib/chatUi'
import { useDevMode } from '../lib/devMode'
import { Check, AlertTriangle, Ban, ChevronRight, Sparkles, Search, Globe, Terminal, Calculator, Code2, FileText, Image, Bot, Wrench, Clock3, ShieldCheck } from 'lucide-react'
import { SkeletonBar } from './ChatSkeleton'
import { thinkingTopic, type Activity, type ActivityGroup, type ActivityStatus, type TurnSegment } from '../lib/activity'
import { SubagentTaskCard } from './SubagentTaskCard'
import { Markdown } from './Markdown'
import { ChangeDiff } from './EditReviewBar'
import { workspaceApi, type FileChange } from '../lib/workspaceBridge'
import { changesUpdated, onChangesUpdated, reviewChange } from '../lib/editReview'

/** A per-kind status mark (activity semantics only). Uses an understated
 *  monochrome arc indicator when active (no colored pulse). */
function StatusMark({ status }: { status: ActivityStatus }) {
  switch (status) {
    case 'active':
      return (
        <span
          className="inline-flex h-3.5 w-3.5 items-center justify-center text-ink-400"
          data-testid="activity-active"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            className="activity-ring-spin"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.75" />
            <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
          </svg>
        </span>
      )
    case 'completed': return <Check size={12} className="text-emerald-500" />
    case 'failed': return <AlertTriangle size={12} className="text-red-500" />
    case 'cancelled': return <Ban size={12} className="text-ink-400" />
    case 'queued':
      return (
        <span className="inline-flex h-3.5 w-3.5 items-center justify-center">
          <span className="h-1.5 w-1.5 rounded-full bg-ink-400/60" />
        </span>
      )
  }
}

/** Elapsed time for an activity: live while running, frozen once settled. */
function fmtElapsed(startedAt?: number, endedAt?: number): string {
  // Older saved feeds have no clock; zero is their explicit unknown-time sentinel.
  if (startedAt === undefined || startedAt === 0) return ''
  const ms = (endedAt ?? Date.now()) - startedAt
  if (ms < 0) return ''
  if (ms < 1000) return '<1s'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rest = s % 60
  return rest === 0 ? `${m}m` : `${m}m ${rest}s`
}

function ToolIcon({ label }: { label: string }) {
  const name = label.trim().toLowerCase()
  const Icon = /^(searching the web|web search|research|brows|fetch)/.test(name) ? Globe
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
  return <Icon size={13} aria-hidden="true" data-testid="activity-tool-icon" className="shrink-0 text-brand-500/80" />
}

type CompletedActivity = Extract<TurnSegment, { kind: 'activity' }>
type WorkEntry = Pick<Activity, 'id' | 'label' | 'detail' | 'output' | 'changeId' | 'status' | 'startedAt' | 'endedAt' | 'text'> & { kind?: string }
type DisplayTurnSegment = TurnSegment | { kind: 'work_summary'; id: string; activities: CompletedActivity[]; steps: WorkEntry[] }

function isFileEdit(activity: { label: string }): boolean {
  return /^(editing|creating|deleting)\s/i.test(activity.label)
    && !/^(editing|creating|deleting)\s+(task plan|directory|image|agent|subagent)(\s|$)/i.test(activity.label)
}

function isContextSetup(segment: TurnSegment): boolean {
  return segment.kind === 'activity' && /conversation context/i.test(segment.label)
}

/** Fold long completed tool runs while keeping every step available on demand. */
function compactCompletedActivityRuns(segments: TurnSegment[]): DisplayTurnSegment[] {
  const out: DisplayTurnSegment[] = []
  for (let i = 0; i < segments.length;) {
    const first = segments[i]
    const previous = out.at(-1)
    if (first.kind === 'text' && previous?.kind === 'text') {
      out[out.length - 1] = { ...previous, text: previous.text + first.text }
      i++
      continue
    }
    if (first.kind !== 'activity' || first.status !== 'completed' || first.subagentCallId || isContextSetup(first)) { out.push(first); i++; continue }
    const run: CompletedActivity[] = []
    const steps: WorkEntry[] = []
    let j = i
    while (j < segments.length) {
      const item = segments[j]
      if (item.kind === 'thinking' && item.status === 'completed') {
        steps.push({ ...item, label: 'Thinking' }); j++; continue
      }
      if (item.kind !== 'activity' || item.status !== 'completed' || item.subagentCallId || isContextSetup(item)) break
      run.push(item)
      steps.push(item)
      j++
    }
    const edits = run.filter(isFileEdit)
    if (edits.length >= 2 || run.length >= 5) {
      out.push({ kind: 'work_summary', id: `work-${run[0].id}`, activities: run, steps })
      i = j
    } else { out.push(...segments.slice(i, j)); i = j }
  }
  return out
}

function WorkSummary({ activities, steps = activities }: { activities: WorkEntry[]; steps?: WorkEntry[] }) {
  const [open, setOpen] = useState(false)
  const edits = activities.filter(isFileEdit)
  const files = [...new Set(edits.map((entry) => entry.label.replace(/^(editing|creating|deleting)\s+/i, ''))) ]
  const start = activities.reduce((value, entry) => Math.min(value, entry.startedAt || Infinity), Infinity)
  const end = activities.reduce((value, entry) => Math.max(value, entry.endedAt || 0), 0)
  const duration = Number.isFinite(start) && end >= start ? fmtElapsed(start, end) : ''
  const summary = edits.length >= 2
    ? `updated ${files.length} file${files.length === 1 ? '' : 's'}`
    : `completed ${activities.length} steps`
  return <li className="py-0.5 text-[12px] leading-relaxed" data-testid="work-summary">
    <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-ink-500 hover:bg-surface-2/70">
      <span className="text-emerald-600"><Check size={13}/></span><span className="min-w-0 flex-1 truncate">{duration ? `Worked for ${duration} · ` : 'Worked · '}{summary}</span><ChevronRight size={12} className={`shrink-0 text-ink-400 transition-transform ${open ? 'rotate-90' : ''}`} />
    </button>
    {edits.length > 0 && <p className="ml-6 truncate text-[11px] text-ink-400">{files.slice(0, 3).join(', ')}{files.length > 3 ? ` +${files.length - 3} more` : ''}</p>}
    {open && <ul className="ml-5 mt-1 space-y-1 border-l border-surface-3 pl-2">{steps.map((entry) => entry.kind === 'thinking' ? <ThinkingLine key={entry.id} activity={{ ...entry, kind: 'thinking' }} /> : <ActivityLine key={entry.id} label={entry.label} detail={entry.detail} output={entry.output} changeId={entry.changeId} status={entry.status} startedAt={entry.startedAt} endedAt={entry.endedAt} />)}</ul>}
  </li>
}

/** One inline activity line: status mark + label (+ optional detail + elapsed). */
export function ActivityLine({ label, detail, output, changeId, status, startedAt, endedAt, onClick }: {
  label: string
  detail?: string
  output?: string
  changeId?: string
  status: ActivityStatus
  startedAt?: number
  endedAt?: number
  onClick?: () => void
}) {
  const [open, setOpen] = useState(false)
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
  const elapsed = fmtElapsed(startedAt, endedAt)
  const review = async (action: 'keep' | 'revert') => {
    if (!change) return
    setBusy(true); setError('')
    try { await reviewChange(change, action) } catch (e) { setError(String(e)); changesUpdated() } finally { setBusy(false) }
  }
  const text = (
    <>
      <span className="[overflow-wrap:anywhere]">{inspectable ? (open ? '▾ ' : '▸ ') : ''}{label}</span>
      {detail ? <span title={detail} className="block [overflow-wrap:anywhere] text-[11px] text-ink-500">{detail}</span> : null}
    </>
  )
  return <li className="py-0.5 text-[12px] leading-relaxed">
    <div className="flex items-start gap-2">
      <span className="mt-0.5 shrink-0"><StatusMark status={status}/></span>
      {inspectable || onClick ? (
        <button
          type="button"
          aria-expanded={inspectable ? open : undefined}
          className={`min-w-0 flex-1 text-left hover:text-ink-600 ${
            status === 'failed' ? 'text-red-600 dark:text-red-400'
            : status === 'cancelled' ? 'text-ink-400'
            : status === 'completed' ? 'text-ink-500'
            : 'text-ink-800'
          }`}
          onClick={() => (inspectable ? setOpen(!open) : onClick?.())}
        >
          <span className="flex items-start gap-1.5"><ToolIcon label={label}/><span className="min-w-0 flex-1">{text}</span></span>
        </button>
      ) : (
        <span className={`min-w-0 flex-1 ${
          status === 'failed' ? 'text-red-600 dark:text-red-400'
          : status === 'cancelled' ? 'text-ink-400'
          : status === 'completed' ? 'text-ink-500'
          : 'text-ink-800'
        }`}>
          <span className="flex items-start gap-1.5"><ToolIcon label={label}/><span className="min-w-0 flex-1">{text}</span></span>
        </span>
      )}
      {elapsed && <span className="shrink-0 tabular-nums text-[10px] text-ink-400" data-testid="activity-elapsed">{elapsed}</span>}
      {status === 'active' && <span className="shrink-0 rounded-full bg-brand-500/10 px-1.5 py-0.5 text-[9px] font-medium text-brand-600 dark:text-brand-400" data-testid="activity-in-progress">In progress</span>}
    </div>
    {open && <div className="ml-5 mt-1 rounded border border-surface-3 bg-surface-1 p-2">
      {change ? <><ChangeDiff change={change}/>{change.status === 'pending' && <div className="mt-2 flex gap-3"><button disabled={busy || status === 'active'} onClick={() => void review('keep')}>Keep edit</button><button disabled={busy || status === 'active'} onClick={() => void review('revert')}>Revert edit</button></div>}</> : changeId ? <p className="text-ink-500">Edit undo is available in the original desktop session and project.</p> : null}
      {output !== undefined && <pre aria-label="Tool response" data-testid="activity-output" className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-700">{output || '(No output)'}</pre>}
      {error && <p role="alert" className="text-red-600">{error}</p>}
    </div>}
  </li>
}

/**
 * A reasoning row. Unlike a tool row it carries the streamed reasoning text, so
 * it is expandable: the collapsed line shows "Thinking" + a topic preview + the
 * live/frozen duration, and clicking reveals the reasoning that was streamed for
 * that phase. Each phase is its own row, so a second reasoning phase after a
 * tool call never overwrites the first.
 *
 * When `autoOpen` is true the row starts expanded: the turn's LATEST thinking
 * phase opens itself (live while it streams and once settled) unless the user
 * explicitly collapses it. Earlier phases stay collapsed.
 */
export function ThinkingLine({ activity, autoOpen }: { activity: Activity; autoOpen?: boolean }) {
  const [manual, setManual] = useState<boolean | null>(null)
  const running = activity.status === 'active' || activity.status === 'queued'
  const elapsed = fmtElapsed(activity.startedAt, activity.endedAt)
  const topic = thinkingTopic(activity.text)
  const hasText = Boolean(activity.text && activity.text.trim())
  // The user's explicit choice wins; otherwise follow the auto-open flag.
  const open = manual ?? Boolean(autoOpen && hasText)
  return (
    <li className="py-0.5 text-[12px] leading-relaxed" data-testid="thinking-row">
      <div className="flex items-start gap-2">
        <span className="mt-1 shrink-0 text-ink-400"><StatusMark status={activity.status} /></span>
        <button
          type="button"
          onClick={() => hasText && setManual(!open)}
          aria-expanded={hasText ? open : undefined}
          disabled={!hasText}
          className={`flex min-w-0 flex-1 items-start gap-1.5 rounded-md px-1.5 py-0.5 -ml-1.5 text-left transition-colors ${
            hasText ? 'hover:bg-surface-2/80 hover:text-ink-800' : 'cursor-default'
          }`}
        >
          {hasText && (
            <ChevronRight
              size={12}
              className={`mt-1 shrink-0 text-ink-400 transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
            />
          )}
          <span className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1 font-medium text-ink-500">
              <Sparkles size={11} className="text-ink-400" />
              <span className={running ? 'thinking-shimmer-text' : ''}>Thinking</span>
            </span>
            {topic && !open ? (
              <span className="block truncate text-[11px] text-ink-400" data-testid="thinking-topic">
                {topic}
              </span>
            ) : null}
          </span>
        </button>
        {elapsed && (
          <span className="mt-0.5 shrink-0 tabular-nums text-[10px] text-ink-400" data-testid="thinking-elapsed">
            {elapsed}
          </span>
        )}
      </div>
      {open && hasText && (
        <div
          className="md-thinking mt-1.5 ml-5 rounded-xl border border-surface-3/70 bg-surface-1/80 px-3.5 py-2.5 [overflow-wrap:anywhere]"
          data-testid="thinking-text"
        >
          {/* Follow the current summary while streaming. Keep the full history
              available on explicit expansion, without pinning the first 320 chars. */}
          <Markdown content={manual !== true ? (activity.text ?? '').trim().split(/\n\s*\n/).filter(Boolean).slice(-1).join('\n\n').slice(-640) : activity.text ?? ''} />
        </div>
      )}
    </li>
  )
}

/**
 * A live "the turn is still running" row.
 *
 * The backend can be silent for a long time between visible events (a slow
 * provider pass, a long tool call, a model that reasons without streaming). When
 * every visible row is already settled the transcript looks frozen — the user
 * cannot tell "still working" from "finished". This row appears only after a real
 * silence and its timer ticks, so the UI proves it is alive without fabricating
 * progress.
 */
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
        <span className="mt-0.5 shrink-0 text-ink-400">
          <StatusMark status="active" />
        </span>
        <div className="min-w-0 flex-1 text-ink-800"><div>{label}</div><div className="mt-2 flex flex-col gap-1.5" aria-hidden="true"><SkeletonBar className="h-2.5 w-52 max-w-[85%]"/><SkeletonBar className="h-2.5 w-40 max-w-[70%]"/></div></div>
        {elapsed && (
          <span className="shrink-0 tabular-nums text-[10px] text-ink-400" data-testid="working-elapsed">
            {elapsed}
          </span>
        )}
      </li>
    </ul>
  )
}

function TurnTiming({ segments }: { segments: TurnSegment[] }) {
  const elapsed = (start?: number, end?: number) => start === undefined ? 0 : Math.max(0, (end ?? Date.now()) - start)
  const format = (ms: number) => ms < 1000 ? '<1s' : `${Math.round(ms / 1000)}s`
  const thinking = segments.reduce((sum, item) => item.kind === 'thinking' ? sum + elapsed(item.startedAt, item.endedAt) : sum, 0)
  const setup = segments.reduce((sum, item) => item.kind === 'activity' && /conversation context/i.test(item.label) ? sum + elapsed(item.startedAt, item.endedAt) : sum, 0)
  const work = segments.reduce((sum, item) => item.kind === 'activity' && !/conversation context/i.test(item.label) ? sum + elapsed(item.startedAt, item.endedAt) : sum, 0)
  const parts = [thinking ? `Thinking ${format(thinking)}` : '', work ? `Working ${format(work)}` : '', setup ? `Setup ${format(setup)}` : ''].filter(Boolean)
  if (!parts.length) return null
  return <div className="mb-1 text-[10px] tabular-nums text-ink-400" aria-label="Turn timing" data-testid="turn-timing">{parts.join(' · ')}</div>
}

/** How long the stream may be silent before the "Working…" row appears (ms).
 *  Short enough that a stalled-looking turn is explained, long enough that normal
 *  token gaps never flash it. */
const SILENCE_MS = 1500

/** Force a re-render every second while `active`, so elapsed times tick live.
 *  Without this a "Thinking · 6s" row freezes at 6s and the turn looks dead even
 *  though the model is still working. */
function useTicker(active: boolean | undefined): void {
  const [, setClock] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setClock((n) => n + 1), 1000)
    return () => window.clearInterval(timer)
  }, [active])
}

/**
 * Report whether the turn is running with nothing visible happening. `lastEventAt`
 * is a getter for the most recent stream event (including server heartbeats), so a
 * long provider pass or tool call is explained instead of looking frozen.
 */
function useSilence(
  streaming: boolean | undefined,
  lastEventAt: (() => number) | undefined,
): boolean {
  // `now` is state (not a render-time clock read) so the component stays pure.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [streaming])
  if (!streaming) return false
  const at = lastEventAt?.() ?? 0
  if (!at) return true
  return now - at >= SILENCE_MS
}

/**
 * The interleaved transcript for one assistant turn: answer text, reasoning
 * phases, and tool steps in the exact order they happened. This is what makes
 * the turn read like Copilot's chat instead of a summary box above the answer.
 */
export function TurnTimeline({
  segments,
  streaming,
  lastEventAt,
  onViewSubagent,
  autoOpenThinking,
}: {
  segments: TurnSegment[]
  /** True while the turn is still running (drives the trailing "Working…" row). */
  streaming?: boolean
  /** Getter for the most recent stream event timestamp (silence detection). */
  lastEventAt?: () => number
  onViewSubagent?: (callId: string) => void
  /** When true (the default user preference), the turn's newest thinking row
   *  expands automatically. */
  autoOpenThinking?: boolean
}) {
  const ui = useChatUi()
  const devMode = useDevMode()
  useTicker(streaming)
  const silent = useSilence(streaming, lastEventAt)
  // A hidden setup row must not split a continued paragraph, table or code fence.
  const visible = devMode ? segments : segments.filter((item) => !isContextSetup(item))
  const displaySegments = compactCompletedActivityRuns(visible)

  // The index of the LAST thinking segment: that row auto-opens (when its text
  // exists), so the newest reasoning — including the live phase — is visible
  // without a click, while earlier phases remain collapsed.
  const latestThinking = displaySegments.reduce(
    (acc, s, i) => (s.kind === 'thinking' ? i : acc),
    -1,
  )
  const latestActive = displaySegments.reduce(
    (acc, s, i) => ('status' in s && (s.status === 'active' || s.status === 'queued') ? i : acc),
    -1,
  )

  if (segments.length === 0) {
    return streaming ? <WorkingLine since={lastEventAt?.()} /> : null
  }
  const trailingIsNonText = displaySegments[displaySegments.length - 1]?.kind !== 'text'
  const showWorking = Boolean(streaming && latestActive === -1 && (silent || trailingIsNonText))
  return (
    <div data-testid="turn-timeline">
      <TurnTiming segments={visible} />
      {displaySegments.map((s, i) => {
        if (s.kind === 'work_summary') return ui.focusMode ? null : <ul key={s.id} className="my-1"><WorkSummary activities={s.activities} steps={s.steps}/></ul>
        if (s.kind === 'activity' && /conversation context/i.test(s.label)) return devMode ? <ul key={s.id} className="my-1"><li className="rounded-md bg-surface-2/50 px-2 py-1 text-[10px] leading-relaxed text-ink-400" data-testid="context-activity-background"><span className="font-medium text-ink-500">{s.label}</span>{s.detail ? <span className="ml-1.5">· {s.detail}</span> : null}</li></ul> : null
        if (s.kind === 'text') {
          return (
            <div
              key={`text-${i}`}
              className={`md text-ink-700 dark:text-ink-700 [overflow-wrap:anywhere] ${streaming && ui.showTypingIndicator && i === displaySegments.length - 1 ? 'streaming-cursor' : ''}`}
            >
              <Markdown content={s.text} />
            </div>
          )
        }
        if (ui.focusMode && (s.status === 'completed' || s.status === 'cancelled')) return null
        const effectiveStatus: ActivityStatus = s.status
        if (s.kind === 'thinking') {
          return (
            <ul key={s.id} className="my-1 space-y-0.5">
              <ThinkingLine
                autoOpen={autoOpenThinking && i === latestThinking}
                activity={{
                  id: s.id,
                  kind: 'thinking',
                  label: 'Thinking',
                  status: effectiveStatus,
                  startedAt: s.startedAt,
                  endedAt: effectiveStatus === 'completed' ? (s.endedAt ?? s.startedAt) : s.endedAt,
                  text: s.text,
                }}
              />
            </ul>
          )
        }
        if (s.subagentCallId) return <ul key={s.id} className="my-1"><SubagentTaskCard title={s.label} detail={s.detail} output={s.output} status={s.status} startedAt={s.startedAt} endedAt={s.endedAt} onClick={onViewSubagent ? () => onViewSubagent(s.subagentCallId!) : undefined} /></ul>
        return (
          <ul key={s.id} className="my-1 space-y-0.5">
            <ActivityLine
              label={s.label}
              detail={s.detail}
              output={s.output}
              changeId={s.changeId}
              status={effectiveStatus}
              startedAt={s.startedAt}
              endedAt={effectiveStatus === 'completed' ? (s.endedAt ?? s.startedAt) : s.endedAt}
              onClick={
                s.subagentCallId && onViewSubagent
                  ? () => onViewSubagent(s.subagentCallId!)
                  : undefined
              }
            />
          </ul>
        )
      })}
      {showWorking && <WorkingLine since={lastEventAt?.()} />}
    </div>
  )
}

/** Lifecycle kinds that are internal plumbing and must never be rendered. */
const HIDDEN_KINDS = new Set(['request', 'saving', 'capability'])

/** The inline activity narrative for one assistant response. */
export function ActivityTimeline({
  groups,
  streaming,
  lastEventAt,
  onViewSubagent,
  autoOpenThinking,
}: {
  groups: ActivityGroup[]
  /** True while the turn is still running (drives the trailing "Working…" row). */
  streaming?: boolean
  /** Getter for the most recent stream event timestamp (silence detection). */
  lastEventAt?: () => number
  onViewSubagent?: (callId: string) => void
  /** When true (default user preference), the newest thinking row auto-expands. */
  autoOpenThinking?: boolean
}) {
  // Flatten groups → entries (groups are only a grouping aid from the reducer).
  const ui = useChatUi()
  const devMode = useDevMode()
  const entries = groups.flatMap((g) => g.entries)
  const filtered = entries.filter((e) => !HIDDEN_KINDS.has(e.kind) && (devMode || e.kind !== 'context') && (!ui.focusMode || !['completed', 'cancelled'].includes(e.status)))
  const work: (Activity | { kind: 'work_summary'; id: string; activities: Activity[] })[] = []
  for (let i = 0; i < filtered.length;) {
    const first = filtered[i]
    if (!['tool', 'local'].includes(first.kind) || first.status !== 'completed' || first.subagentCallId) { work.push(first); i++; continue }
    const run: Activity[] = []
    let j = i
    while (j < filtered.length && ['tool', 'local'].includes(filtered[j].kind) && filtered[j].status === 'completed' && !filtered[j].subagentCallId) run.push(filtered[j++])
    const edits = run.filter(isFileEdit)
    if (edits.length >= 2 || run.length >= 5) { work.push({ kind: 'work_summary', id: `work-${run[0].id}`, activities: run }); i = j }
    else { work.push(first); i++ }
  }
  useTicker(streaming)
  const silent = useSilence(streaming, lastEventAt)
  // Index of the last thinking entry within `work` (for the auto-open rule).
  let lastThinking = -1
  let lastActive = -1
  work.forEach((e, i) => {
    if (e.kind === 'thinking') lastThinking = i
    if ('status' in e && (e.status === 'active' || e.status === 'queued')) lastActive = i
  })

  if (work.length === 0) {
    return streaming ? <WorkingLine since={lastEventAt?.()} /> : null
  }
  const showWorking = Boolean(streaming && lastActive === -1 && silent)

  // Inline list — no box, no border, no scroll region, no summary line. It sits
  // directly in the conversation flow above the answer, exactly like Copilot.
  return (
    <>
      <ul className="mb-2 space-y-0.5" data-testid="activity-timeline">
        {work.map((e, i) => {
          if (e.kind === 'work_summary') return <WorkSummary key={e.id} activities={e.activities}/>
          const effectiveStatus: ActivityStatus = e.status
          const effectiveEnd = effectiveStatus === 'completed' ? (e.endedAt ?? e.startedAt) : e.endedAt
          if (e.kind === 'subagent') return <SubagentTaskCard key={e.id} title={e.label} detail={e.detail} output={e.output} status={e.status} startedAt={e.startedAt} endedAt={e.endedAt} onClick={e.subagentCallId && onViewSubagent ? () => onViewSubagent(e.subagentCallId!) : undefined} />
          return e.kind === 'thinking' ? (
            <ThinkingLine
              key={e.id}
              autoOpen={autoOpenThinking && i === lastThinking}
              activity={{ ...e, status: effectiveStatus, endedAt: effectiveEnd }}
            />
          ) : (
            <ActivityLine
              key={e.id}
              label={e.label}
              detail={e.detail}
              output={e.output}
              changeId={e.changeId}
              status={effectiveStatus}
              startedAt={e.startedAt}
              endedAt={effectiveEnd}
              onClick={e.subagentCallId && onViewSubagent ? () => onViewSubagent(e.subagentCallId!) : undefined}
            />
          )
        })}
      </ul>
      {showWorking && <WorkingLine since={lastEventAt?.()} />}
    </>
  )
}
