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
// What is NEVER shown: "Preparing context", "Sending request", "Saving your
// response", "Activating capabilities", or any other internal lifecycle step.
//
// When the turn completes the lines simply stop updating and stay as a quiet
// record above the answer. There is no "N steps · done" summary line. Failures
// keep their red row (an error must never disappear).
//
// Design goals: real status transitions only (never fabricated progress), real
// elapsed times, never exposes chain-of-thought or prompts.

import { useEffect, useState } from 'react'
import { Loader2, Check, AlertTriangle, Ban, ChevronRight } from 'lucide-react'
import { thinkingTopic, type Activity, type ActivityGroup, type ActivityStatus, type TurnSegment } from '../lib/activity'
import { Markdown } from './Markdown'

/** A per-kind status mark (activity semantics only). */
function StatusMark({ status }: { status: ActivityStatus }) {
  switch (status) {
    case 'active': return <Loader2 size={12} className="animate-spin text-brand-500" data-testid="activity-active" />
    case 'completed': return <Check size={12} className="text-emerald-500" />
    case 'failed': return <AlertTriangle size={12} className="text-red-500" />
    case 'cancelled': return <Ban size={12} className="text-ink-400" />
    case 'queued': return <Loader2 size={12} className="animate-spin text-ink-400" />
  }
}

/** Elapsed time for an activity: live while running, frozen once settled. */
function fmtElapsed(startedAt?: number, endedAt?: number): string {
  if (startedAt === undefined) return ''
  const ms = (endedAt ?? Date.now()) - startedAt
  if (ms < 0) return ''
  if (ms < 1000) return '<1s'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rest = s % 60
  return rest === 0 ? `${m}m` : `${m}m ${rest}s`
}

/** One inline activity line: status mark + label (+ optional detail + elapsed). */
export function ActivityLine({ label, detail, status, startedAt, endedAt, onClick }: {
  label: string
  detail?: string
  status: ActivityStatus
  startedAt?: number
  endedAt?: number
  onClick?: () => void
}) {
  const elapsed = fmtElapsed(startedAt, endedAt)
  const text = (
    <>
      <span className="[overflow-wrap:anywhere]">{label}</span>
      {detail ? <span className="block truncate text-[11px] text-ink-500">{detail}</span> : null}
    </>
  )
  return (
    <li className="flex items-start gap-2 py-0.5 text-[12px] leading-relaxed">
      <span className="mt-0.5 shrink-0 text-ink-400"><StatusMark status={status} /></span>
      {onClick ? (
        <button type="button" className="min-w-0 flex-1 text-left hover:text-ink-600" onClick={onClick}>
          {text}
        </button>
      ) : (
        <span
          className={`min-w-0 flex-1 ${
            status === 'failed' ? 'text-red-600 dark:text-red-400'
            : status === 'cancelled' ? 'text-ink-400'
            : status === 'completed' ? 'text-ink-500'
            : 'text-ink-800'
          }`}
        >
          {text}
        </span>
      )}
      {elapsed && (
        <span className="shrink-0 tabular-nums text-[10px] text-ink-400" data-testid="activity-elapsed">
          {elapsed}
        </span>
      )}
    </li>
  )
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
        <span className="mt-0.5 shrink-0 text-ink-400"><StatusMark status={activity.status} /></span>
        <button
          type="button"
          onClick={() => hasText && setManual(!open)}
          aria-expanded={hasText ? open : undefined}
          disabled={!hasText}
          className={`flex min-w-0 flex-1 items-start gap-1 text-left ${
            hasText ? 'hover:text-ink-600' : 'cursor-default'
          }`}
        >
          {hasText && (
            <ChevronRight
              size={12}
              className={`mt-1 shrink-0 text-ink-400 transition-transform ${open ? 'rotate-90' : ''}`}
            />
          )}
          <span className="min-w-0 flex-1">
            <span className={running ? 'text-ink-800' : 'text-ink-500'}>Thinking</span>
            {topic && !open ? (
              <span className="block truncate text-[11px] text-ink-500" data-testid="thinking-topic">
                {topic}
              </span>
            ) : null}
          </span>
        </button>
        {elapsed && (
          <span className="shrink-0 tabular-nums text-[10px] text-ink-400" data-testid="thinking-elapsed">
            {elapsed}
          </span>
        )}
      </div>
      {open && hasText && (
        <div
          className="mt-1 whitespace-pre-wrap border-l-2 border-surface-3 pl-3 text-[11.5px] leading-relaxed text-ink-500 [overflow-wrap:anywhere]"
          data-testid="thinking-text"
        >
          {activity.text}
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
export function WorkingLine({ since }: { since?: number }) {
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
        <span className="min-w-0 flex-1 text-ink-800">Working…</span>
        {elapsed && (
          <span className="shrink-0 tabular-nums text-[10px] text-ink-400" data-testid="working-elapsed">
            {elapsed}
          </span>
        )}
      </li>
    </ul>
  )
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
  useTicker(streaming)
  const silent = useSilence(streaming, lastEventAt)

  // The index of the LAST thinking segment: that row auto-opens (when its text
  // exists), so the newest reasoning — including the live phase — is visible
  // without a click, while earlier phases remain collapsed.
  const latestThinking = segments.reduce(
    (acc, s, i) => (s.kind === 'thinking' ? i : acc),
    -1,
  )

  if (segments.length === 0) {
    return streaming ? <WorkingLine since={lastEventAt?.()} /> : null
  }
  return (
    <div data-testid="turn-timeline">
      {segments.map((s, i) => {
        if (s.kind === 'text') {
          return (
            <div
              key={`text-${i}`}
              className="md text-ink-700 dark:text-ink-700 [overflow-wrap:anywhere]"
            >
              <Markdown content={s.text} />
            </div>
          )
        }
        if (s.kind === 'thinking') {
          return (
            <ul key={s.id} className="my-1 space-y-0.5">
              <ThinkingLine
                autoOpen={autoOpenThinking && i === latestThinking}
                activity={{
                  id: s.id,
                  kind: 'thinking',
                  label: 'Thinking',
                  status: s.status,
                  startedAt: s.startedAt,
                  endedAt: s.endedAt,
                  text: s.text,
                }}
              />
            </ul>
          )
        }
        return (
          <ul key={s.id} className="my-1 space-y-0.5">
            <ActivityLine
              label={s.label}
              detail={s.detail}
              status={s.status}
              startedAt={s.startedAt}
              endedAt={s.endedAt}
              onClick={
                s.subagentCallId && onViewSubagent
                  ? () => onViewSubagent(s.subagentCallId!)
                  : undefined
              }
            />
          </ul>
        )
      })}
      {silent && <WorkingLine since={lastEventAt?.()} />}
    </div>
  )
}

/** Lifecycle kinds that are internal plumbing and must never be rendered. */
const HIDDEN_KINDS = new Set(['context', 'request', 'saving', 'capability'])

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
  const entries = groups.flatMap((g) => g.entries)
  const work = entries.filter((e) => !HIDDEN_KINDS.has(e.kind))
  useTicker(streaming)
  const silent = useSilence(streaming, lastEventAt)
  // Index of the last thinking entry within `work` (for the auto-open rule).
  let lastThinking = -1
  work.forEach((e, i) => {
    if (e.kind === 'thinking') lastThinking = i
  })

  if (work.length === 0) {
    return streaming ? <WorkingLine since={lastEventAt?.()} /> : null
  }

  // Inline list — no box, no border, no scroll region, no summary line. It sits
  // directly in the conversation flow above the answer, exactly like Copilot.
  return (
    <>
      <ul className="mb-2 space-y-0.5" data-testid="activity-timeline">
        {work.map((e, i) =>
          e.kind === 'thinking' ? (
            <ThinkingLine key={e.id} autoOpen={autoOpenThinking && i === lastThinking} activity={e} />
          ) : (
            <ActivityLine
              key={e.id}
              label={e.label}
              detail={e.detail}
              status={e.status}
              startedAt={e.startedAt}
              endedAt={e.endedAt}
              onClick={e.subagentCallId && onViewSubagent ? () => onViewSubagent(e.subagentCallId!) : undefined}
            />
          ),
        )}
      </ul>
      {silent && <WorkingLine since={lastEventAt?.()} />}
    </>
  )
}
