// Main-agent assignments, persisted result previews and a responsive task inspector.
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, Brain, ChevronDown, GitBranch, Sparkles, Wrench, X } from 'lucide-react'
import type { ActivityStatus } from '../lib/activity'
import { Markdown } from './Markdown'

export interface SubagentToolCallEvent {
  id: string
  name: string
  status: string
  arguments?: string
  result?: string
}

export interface SubagentFeedEvent {
  type: 'thinking' | 'delta' | 'tool'
  text?: string
  tool?: SubagentToolCallEvent
}

export interface SubagentDetail {
  callId: string
  role: string
  status: string
  message?: string
  retryable?: boolean
  output?: string
  /** Accumulated live feed events (thinking, deltas, tool calls). */
  feed?: SubagentFeedEvent[]
  /** Accumulated thinking text (collapsed). */
  thinking?: string
  /** Accumulated content text. */
  content?: string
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

function ToolCallLine({ tool }: { tool: SubagentToolCallEvent }) {
  const [expanded, setExpanded] = useState(false)
  const statusIcon = tool.status === 'success' ? '✓' : tool.status === 'error' ? '✗' : '…'
  const statusColor = tool.status === 'success' ? 'text-emerald-600' : tool.status === 'error' ? 'text-red-500' : 'text-ink-400'
  return (
    <div className="rounded-lg border border-surface-3 bg-surface-1 text-xs">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-surface-2"
      >
        <Wrench size={12} className="shrink-0 text-ink-400" />
        <span className="min-w-0 flex-1 truncate font-medium text-ink-700">{tool.name}</span>
        <span className={`shrink-0 font-mono ${statusColor}`}>{statusIcon}</span>
        <ChevronDown size={12} className={`shrink-0 text-ink-400 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>
      {expanded && (
        <div className="border-t border-surface-3 px-3 py-2 text-ink-600">
          {tool.arguments && (
            <div className="mb-2">
              <span className="font-medium text-ink-500">Arguments:</span>
              <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px]">{tool.arguments}</pre>
            </div>
          )}
          {tool.result && (
            <div>
              <span className="font-medium text-ink-500">Result:</span>
              <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px]">{tool.result}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ThinkingBlock({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false)
  const preview = text.slice(0, 200)
  const hasMore = text.length > 200
  return (
    <div className="rounded-lg border border-purple-200 bg-purple-50 text-xs dark:border-purple-900/50 dark:bg-purple-950/30">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-start gap-2 px-3 py-2 text-left"
      >
        <Brain size={12} className="mt-0.5 shrink-0 text-purple-500" />
        <span className="min-w-0 flex-1 text-purple-700 dark:text-purple-300">
          {expanded || !hasMore ? text : `${preview}…`}
        </span>
        {hasMore && <ChevronDown size={12} className={`shrink-0 text-purple-400 transition-transform ${expanded ? 'rotate-180' : ''}`} />}
      </button>
    </div>
  )
}

export function SubagentDetailModal({ sub, onClose }: { sub: SubagentDetail; onClose: () => void }) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const feedEnd = useRef<HTMLDivElement>(null)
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

  // Auto-scroll to end when new feed events arrive
  useEffect(() => {
    if (sub.status === 'running' || sub.status === 'active') {
      feedEnd.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [sub.feed?.length, sub.content?.length, sub.thinking?.length, sub.status])

  const isWorking = sub.status === 'running' || sub.status === 'active' || sub.status === 'queued'
  const hasLiveFeed = sub.feed && sub.feed.length > 0
  const hasThinking = sub.thinking && sub.thinking.trim().length > 0
  const hasContent = sub.content && sub.content.trim().length > 0

  // Render feed events grouped by type
  const renderFeed = () => {
    if (!sub.feed || sub.feed.length === 0) return null
    const elements: React.ReactNode[] = []
    let thinkingAccum = ''
    let contentAccum = ''

    for (let i = 0; i < sub.feed.length; i++) {
      const ev = sub.feed[i]
      if (ev.type === 'thinking' && ev.text) {
        thinkingAccum += ev.text
        // Flush when next is not thinking or end
        const next = sub.feed[i + 1]
        if (!next || next.type !== 'thinking') {
          if (thinkingAccum.trim()) {
            elements.push(<ThinkingBlock key={`thinking-${i}`} text={thinkingAccum} />)
          }
          thinkingAccum = ''
        }
      } else if (ev.type === 'delta' && ev.text) {
        contentAccum += ev.text
        // Flush when next is not delta or end
        const next = sub.feed[i + 1]
        if (!next || next.type !== 'delta') {
          if (contentAccum.trim()) {
            elements.push(
              <div key={`content-${i}`} className="rounded-lg border border-surface-3 bg-surface-1 px-3 py-2 text-sm text-ink-700">
                <Markdown content={contentAccum} />
              </div>
            )
          }
          contentAccum = ''
        }
      } else if (ev.type === 'tool' && ev.tool) {
        elements.push(<ToolCallLine key={`tool-${ev.tool.id}-${i}`} tool={ev.tool} />)
      }
    }
    return elements
  }

  return createPortal(<div className="fixed inset-0 z-[60] flex justify-end bg-black/50" onClick={onClose}>
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} tabIndex={-1}
      className="flex h-full w-full min-w-0 flex-col bg-surface-0 shadow-2xl outline-none sm:max-w-xl sm:border-l sm:border-surface-3"
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', paddingLeft: 'env(safe-area-inset-left, 0px)', paddingRight: 'env(safe-area-inset-right, 0px)' }} onClick={(event) => event.stopPropagation()}>
      <header className="flex shrink-0 items-center gap-3 border-b border-surface-3 px-4 py-2">
        <GitBranch size={18} className="text-ink-500" aria-hidden="true" /><h2 id={`${id}-title`} className="flex-1 text-sm font-semibold text-ink-900">Agent task</h2>
        <button type="button" onClick={onClose} aria-label="Close task details" className="flex h-12 w-12 items-center justify-center rounded-xl text-ink-500 hover:bg-surface-2" data-testid="subagent-close"><X size={20} /></button>
      </header>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-6">
        <section className="space-y-2">
          <p className="text-xs text-ink-500">Assigned and coordinated by the main agent</p>
          <h3 className="text-lg font-semibold text-ink-900 [overflow-wrap:anywhere]">{sub.role || 'Agent assignment'}</h3>
          <p role="status" className="flex items-center gap-2 text-sm font-medium text-ink-600">
            {isWorking && <span aria-hidden="true" className="inline-block h-2 w-2 animate-pulse rounded-full bg-brand-500 motion-reduce:animate-none" />}
            {statusLabels[sub.status] ?? 'Status unavailable'}
          </p>
          {sub.message && <p className="whitespace-pre-wrap text-sm text-ink-600 [overflow-wrap:anywhere]">{sub.message}</p>}
        </section>

        {/* Live feed section */}
        {(hasLiveFeed || hasThinking || hasContent) && (
          <section className="space-y-3 border-t border-surface-3 pt-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-ink-900">
              <Sparkles size={14} className="text-brand-500" />
              Live activity
            </h3>
            <div className="space-y-2">
              {hasLiveFeed && renderFeed()}
              {!hasLiveFeed && hasThinking && <ThinkingBlock text={sub.thinking!} />}
              {!hasLiveFeed && hasContent && (
                <div className="rounded-lg border border-surface-3 bg-surface-1 px-3 py-2 text-sm text-ink-700">
                  <Markdown content={sub.content!} />
                </div>
              )}
              {isWorking && (
                <div className="flex items-center gap-2 text-xs text-ink-400">
                  <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                  Working…
                </div>
              )}
            </div>
            <div ref={feedEnd} />
          </section>
        )}

        {/* Result section */}
        <section className="min-w-0 border-t border-surface-3 pt-4">
          <h3 className="mb-3 text-sm font-semibold text-ink-900">Result preview</h3>
          {sub.output ? (
            <div className="md text-sm text-ink-700 [overflow-wrap:anywhere]"><Markdown content={sub.output} /></div>
          ) : (
            <p className="text-sm text-ink-500">
              {isWorking
                ? 'The agent is working. Its result will appear here when it returns to the main agent.'
                : 'No written result was returned. The main agent can continue the work.'}
            </p>
          )}
        </section>
      </div>
    </div>
  </div>, document.body)
}
