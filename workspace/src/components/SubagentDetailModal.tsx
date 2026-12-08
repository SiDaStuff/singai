// Responsive task inspector using the main conversation's exact feed renderer.
import { useEffect, useId, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { GitBranch, Sparkles, X } from 'lucide-react'
import { subagentFeedSegments, type SubagentFeedEvent } from '../lib/subagentFeed'
import { useChatUi } from '../lib/chatUi'
import { TurnTimeline } from './ActivityTimeline'
import { Markdown } from './Markdown'

export type { SubagentFeedEvent, SubagentToolCallEvent } from '../lib/subagentFeed'

export interface SubagentDetail {
  callId: string
  role: string
  status: string
  message?: string
  retryable?: boolean
  output?: string
  feed?: SubagentFeedEvent[]
  thinking?: string
  content?: string
}

const statusLabels: Record<string, string> = { queued: 'Queued', active: 'Working', running: 'Working', completed: 'Completed', failed: 'Failed', timed_out: 'Timed out', cancelled: 'Stopped' }

export function SubagentDetailModal({ sub, onClose }: { sub: SubagentDetail; onClose: () => void }) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const feedEnd = useRef<HTMLDivElement>(null)
  const openedAt = useRef(Date.now())
  const close = useRef(onClose)
  const ui = useChatUi()
  const segments = useMemo(() => subagentFeedSegments(sub), [sub.feed, sub.thinking, sub.content, sub.status])
  const lastEventAt = () => sub.feed?.[sub.feed.length - 1]?.at ?? openedAt.current
  const isWorking = sub.status === 'running' || sub.status === 'active' || sub.status === 'queued'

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

  useEffect(() => {
    if (isWorking) feedEnd.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [sub.feed?.length, sub.content?.length, sub.thinking?.length, isWorking])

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

        {(isWorking || segments.length > 0) && (
          <section className="space-y-3 border-t border-surface-3 pt-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-ink-900">
              <Sparkles size={14} className="text-brand-500" />
              Live activity
            </h3>
            <TurnTimeline segments={segments} streaming={isWorking} lastEventAt={lastEventAt} autoOpenThinking={ui.autoOpenThinking} />
            <div ref={feedEnd} />
          </section>
        )}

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
