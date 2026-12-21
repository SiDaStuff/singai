import { useState } from 'react'
import { Cpu } from 'lucide-react'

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

const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`)

/**
 * A subtle context-usage indicator (Part 5): shows an approximate % of the model
 * context window used and whether older content is summarized. Expandable panel
 * shows breakdown. Never claims exact token counts.
 */
export function ContextIndicator({ data }: { data: ContextIndicatorData | null }) {
  const [open, setOpen] = useState(false)
  if (!data) return null
  const pct = data.unknown || data.capacity <= 0 ? null : Math.round((data.used / data.capacity) * 100)
  if (pct === null && !data.summarized) return null
  const color = pct === null ? 'text-ink-400' : pct >= 80 ? 'text-amber-600' : pct >= 65 ? 'text-amber-500' : 'text-ink-400'

  return (
    <div className="relative select-none">
      <button
        onClick={() => setOpen((o) => !o)}
        title={data.approximate ? 'Context usage (estimated)' : 'Context usage (last provider report)'}
        aria-label={pct === null ? 'Context summarized' : `Context usage ${pct}%`}
        className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${color} hover:bg-surface-2`}
      >
        <Cpu size={12} />
        {pct === null ? 'context summarized' : `${pct}% context`}
        {pct !== null && data.summarized && <span className="text-brand-600">· summarized</span>}
      </button>
      {open && (
        <div className="absolute bottom-full right-0 z-30 mb-2 w-56 rounded-xl border border-surface-3 bg-surface-1 p-3 text-[12px] shadow-lg">
          <div className="mb-1 flex justify-between"><span className="text-ink-500">{data.approximate ? 'Estimated input' : 'Last prompt input'}</span><span className="font-mono text-ink-800">{fmt(data.used)} tok</span></div>
          <div className="mb-1 flex justify-between"><span className="text-ink-500">Model capacity</span><span className="font-mono text-ink-800">{data.unknown ? 'unknown' : fmt(data.capacity) + ' tok'}</span></div>
          <div className="mb-1 flex justify-between"><span className="text-ink-500">Output reserved</span><span className="font-mono text-ink-800">{fmt(data.reservedOutput)} tok</span></div>
          <div className="mb-1 flex justify-between"><span className="text-ink-500">Older content</span><span className="text-ink-800">{data.summarized ? 'summarized' : 'full history'}</span></div>
          {data.approximate && (
            <p className="mt-1 border-t border-surface-2 pt-1 text-[10px] text-ink-400">
              Approximate token estimate (no exact tokenizer for this model).
            </p>
          )}
        </div>
      )}
    </div>
  )
}
