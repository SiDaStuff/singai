// DevStatsPanel: a content-free, per-turn debug panel shown only when Developer
// mode is enabled. Surfaces the metrics needed to diagnose streaming/execution
// issues (why a response ended, latency, tokens/sec, tool/subagent counts). It
// never logs prompts, reasoning, tool results, credentials, or message content —
// only counts and timings. Content-free by design.

export interface TurnStats {
  /** Total wall time from submit to terminal, ms. */
  totalMs: number
  /** Time to first SSE event, ms. */
  firstEventMs: number
  /** Time to first text delta, ms. */
  firstDeltaMs: number
  /** Number of text deltas streamed. */
  deltas: number
  /** Approximate output characters produced (answer content). */
  outputChars: number
  /** Approximate reasoning (thinking) characters streamed. */
  thinkingChars: number
  /** Number of SSE tool events. */
  toolEvents: number
  /** Number of provider passes (server-side when reported through events). */
  passes: number
  /** Finish reason reported by the provider: 'stop' | 'length' | 'incomplete'. */
  finishReason: string
  /** Whether the harness judged the answer cut mid-sentence. */
  looksInterrupted: boolean
  /** Contract / execution declared? (did begin_task_execution run). */
  declaredExecution: boolean
  /** Persistence flush time, ms. */
  flushMs: number
  /** Provider-reported input tokens, if any. */
  providerInputTokens?: number
  /** Provider-reported output tokens, if any. */
  providerOutputTokens?: number
  /** Provider-reported reasoning (thinking) tokens, when it separates them.
   *  Content-free proof that an effort level actually produced reasoning. */
  reasoningTokens?: number
}

function fmtMs(ms: number): string {
  if (!ms && ms !== 0) return '—'
  return ms < 1 ? `${Math.round(ms * 1000)}µs` : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

function tokensPerSec(chars: number, ms: number): string {
  if (!ms || ms <= 0 || !chars) return '—'
  // ~4 chars per token (approximate, content-free estimate).
  const tok = chars / 4
  return `${(tok / (ms / 1000)).toFixed(1)} tok/s`
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[11px] leading-tight">
      <span className="text-ink-500">{k}</span>
      <span className="font-mono tabular-nums text-ink-800">{v}</span>
    </div>
  )
}

export function DevStatsPanel({ stats }: { stats: TurnStats | null }) {
  if (!stats) return null
  const interrupted = stats.finishReason === 'incomplete' || stats.finishReason === 'length' || stats.looksInterrupted
  return (
    <div className="mt-2 rounded-lg border border-surface-3 bg-surface-0 px-3 py-2 text-left" data-testid="dev-stats">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-ink-400">Dev stats</span>
        <span
          className={`rounded-full px-1.5 py-px text-[9px] font-medium ${
            interrupted ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400' : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
          }`}
        >
          {interrupted ? 'interrupted' : 'clean'}
        </span>
      </div>
      <div className="space-y-0.5">
        <Row k="Total" v={fmtMs(stats.totalMs)} />
        <Row k="First event / first delta" v={`${fmtMs(stats.firstEventMs)} / ${fmtMs(stats.firstDeltaMs)}`} />
        <Row k="Answer speed" v={tokensPerSec(stats.outputChars, stats.totalMs - stats.firstDeltaMs)} />
        <Row k="Output / thinking chars" v={`${stats.outputChars} / ${stats.thinkingChars}`} />
        <Row k="Deltas / tool events / passes" v={`${stats.deltas} / ${stats.toolEvents} / ${stats.passes}`} />
        <Row k="Finish reason" v={stats.finishReason + (stats.looksInterrupted ? ' (cut mid-sentence)' : '')} />
        <Row k="Reasoning tokens" v={stats.reasoningTokens != null ? String(stats.reasoningTokens) : 'not reported'} />
        <Row k="Execution contract" v={stats.declaredExecution ? 'declared' : 'none'} />
        <Row k="Flush" v={fmtMs(stats.flushMs)} />
        {stats.providerInputTokens != null && <Row k="Provider tokens (in/out)" v={`${stats.providerInputTokens} / ${stats.providerOutputTokens ?? '?'}`} />}
      </div>
    </div>
  )
}