import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { CircleHelp } from 'lucide-react'

export interface ContextIndicatorData {
  /** Estimated input tokens used (approximate). */
  used: number
  /** Model context window in tokens (0 = unknown). */
  capacity: number
  /** Reserved output tokens. */
  reservedOutput: number
  /** Model window unknown. */
  unknown: boolean
  /** This conversation has a compaction summary. */
  summarized: boolean
  /** Approximate, not exact tokenizer. */
  approximate: boolean
}

function ComposerPopover({ label, trigger, children, centered = false }: {
  label: string
  trigger: ReactNode
  children: ReactNode
  centered?: boolean
}) {
  const [open, setOpen] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const dismiss = (event: Event) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      button.current?.focus()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])
  return (
    <div className="relative flex shrink-0" ref={container}>
      <button type="button" ref={button} onClick={() => setOpen((value) => !value)} title={label}
        aria-label={label} aria-expanded={open} aria-controls={open ? id : undefined}
        className={'inline-flex items-center justify-center gap-1 rounded-full text-ink-500 hover:bg-surface-2 hover:text-ink-800 focus-visible:ring-2 focus-visible:ring-brand-500 ' +
          (centered ? 'min-h-6 px-1 text-[11px]' : 'h-10 w-10 lg:h-8 lg:w-8')}>
        {trigger}
      </button>
      {open && (
        <div id={id} role="region" aria-label={label}
          className={'absolute bottom-full z-40 mb-2 max-h-[55dvh] overflow-y-auto rounded-2xl border border-surface-3 bg-surface-1 p-4 text-left text-xs leading-5 text-ink-700 shadow-lg ' +
            (centered ? 'left-1/2 w-72 max-w-[85vw] -translate-x-1/2' : 'right-0 w-64 max-w-[calc(100vw-7rem)]')}>
          {children}
        </div>
      )}
    </div>
  )
}

export function AccuracyInfo() {
  return (
    <ComposerPopover label="AI accuracy information" centered trigger={<>Sing AI can make mistakes. Check important info. <CircleHelp size={12} className="shrink-0" /></>}>
      <p className="mb-1 font-semibold text-ink-900">Sing AI can make mistakes</p>
      <p>Check important facts, dates and numbers against the original sources. Open citations to confirm they support the answer, and review changes before using them.</p>
    </ComposerPopover>
  )
}

export function ContextIndicator({ data, onCompact, compacting, disabled }: {
  data: ContextIndicatorData | null
  onCompact: () => void
  compacting?: boolean
  disabled?: boolean
}) {
  const capacity = data && !data.unknown ? data.capacity : 0
  const pct = data && capacity > 0 ? Math.max(0, 100 * data.used / capacity) : null
  const usage = pct === null ? 'Unknown capacity' : Math.round(pct) + '% used'
  const ring = (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.5">
      <circle cx="10" cy="10" r="8" opacity="0.24" strokeDasharray={pct === null ? '2 2' : undefined} />
      {pct !== null && <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
        strokeDasharray={Math.min(100, pct) + ' 100'} className={pct >= 80 ? 'text-amber-500' : 'text-brand-500'} />}
    </svg>
  )
  return (
    <ComposerPopover label={'Context usage · ' + usage} trigger={ring}>
      <div className="mb-2 flex items-center justify-between gap-2 font-semibold text-ink-900">
        <span>Context</span><span className="tabular-nums">{usage}</span>
      </div>
      {data ? <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 tabular-nums [&_dd]:text-right [&_dt]:text-ink-500">
        <dt>{data.approximate ? 'Estimated input' : 'Last prompt input'}</dt><dd>{data.used.toLocaleString()} tokens</dd>
        <dt>Model capacity</dt><dd>{capacity ? capacity.toLocaleString() : 'Unknown'}</dd>
        <dt>Output reserved</dt><dd>{data.reservedOutput.toLocaleString()}</dd>
        <dt>Older content</dt><dd>{data.summarized ? 'Summarized' : 'Full history'}</dd>
      </dl> : <p>Usage will appear once your conversation loads.</p>}
      <p className="mt-3 border-t border-surface-3 pt-2 text-[11px] leading-4 text-ink-500">
        Compaction summarizes older messages for the model. Your original messages stay in this chat.
      </p>
      <button type="button" onClick={onCompact} disabled={disabled || compacting} aria-busy={!!compacting}
        className="mt-3 w-full rounded-lg bg-brand-600 px-3 py-2 font-medium text-white hover:bg-brand-500 disabled:opacity-50">
        {compacting ? 'Compacting…' : 'Compact now'}
      </button>
    </ComposerPopover>
  )
}
