// Model-aware context budgeting (Part 1).
//
// Given a model's catalog capabilities (context window, max output tokens), this
// computes how many input tokens we can safely use, and estimates the cost of a
// piece of conversation context (messages, tool messages, summaries, images).
//
// Token accounting is deliberately CONSERVATIVE and approximate unless a real
// tokenizer is available for the exact model — we never claim exact counts. A
// safety margin is configurable.

export interface ModelBudgetInfo {
  /** Model context window in tokens (0 → unknown/unlimited-ish). */
  contextWindow: number
  /** Max output tokens reserved for the model's completion. */
  maxOutputTokens: number
  /** Reserved output tokens actually used in the budget. */
  reservedOutput: number
  /** Safety margin reserved on top of input. */
  safetyMargin: number
  /** Whether exact tokenization is available for this model. */
  exactTokenizer: boolean
}

/** Estimated tokens for text. Conservative when no exact tokenizer: ~4 chars →
 *  ~5 tokens (headroom for code/punctuation), never 0 for non-empty text. */
export function estimateTokens(text: string): number {
  if (!text) return 0
  // Rough: ~4 characters per token for English; conservative factor 1.2x.
  return Math.max(1, Math.ceil(text.length / 3.4))
}

/** Per-model exact tokenizer availability. Only models with a REAL wired tokenizer
 *  return true. Until a tokenizer is integrated, every model is approximate — we
 *  never claim exactness. (Keyed by full_id so a future tokenizer can be added.) */
const EXACT_TOKENIZER_MODELS = new Set<string>([])
export function hasExactTokenizer(fullId: string): boolean {
  return EXACT_TOKENIZER_MODELS.has(fullId.toLowerCase())
}

/** Approximate tokens for an image reference (we only pass refs/bytes when
 *  required; a broad per-image cost is conservative). */
export function estimateImageTokens(): number {
  return 384 // conservative stand-in; not exact
}

/** Compute the usable input-token budget for a model.
 *  usableInput = contextWindow − reservedOutput − safetyMargin.
 *  If contextWindow is unknown (0) we can't budget; return a sentinel meaning
 *  "unlimited/unknown" so callers treat it as optimistic with a warning. */
export function inputBudget(
  model: { context_window?: number | null; max_output_tokens?: number | null; full_id?: string },
  opts: { safetyTokens?: number; minOutputReserve?: number } = {},
): ModelBudgetInfo {
  const contextWindow = model.context_window && model.context_window > 0 ? model.context_window : 0
  const maxOutputTokens = model.max_output_tokens && model.max_output_tokens > 0 ? model.max_output_tokens : 0
  const safetyMargin = opts.safetyTokens ?? 512
  const minOutput = opts.minOutputReserve ?? 1024
  // Reserve output: the model's own max, or a floor, but never more than 25% of
  // the window (so we don't starve input).
  let reservedOutput = maxOutputTokens > 0 ? maxOutputTokens : minOutput
  if (contextWindow > 0) {
    reservedOutput = Math.min(reservedOutput, Math.floor(contextWindow * 0.25))
    reservedOutput = Math.max(reservedOutput, Math.min(minOutput, contextWindow))
  }
  const exactTokenizer = hasExactTokenizer(model.full_id ?? '')
  return { contextWindow, maxOutputTokens, reservedOutput, safetyMargin, exactTokenizer }
}

/** Usable input tokens for a model (0 → context window unknown). */
export function usableInputTokens(b: ModelBudgetInfo): number {
  if (b.contextWindow === 0) return 0
  return Math.max(0, b.contextWindow - b.reservedOutput - b.safetyMargin)
}

/** Estimate the token cost of a context segment (messages, tool result, etc). */
export function segmentTokens(
  seg:
    | string
    | { content?: string; images?: number; tool_call?: boolean }
    | Array<string | { content?: string; images?: number }>,
): number {
  if (typeof seg === 'string') return estimateTokens(seg)
  if (Array.isArray(seg)) return seg.reduce((acc, s) => acc + segmentTokens(s), 0)
  let n = estimateTokens(seg.content ?? '')
  if (seg.images && seg.images > 0) n += estimateImageTokens() * seg.images
  if (seg.tool_call) n += 16 // tool-call framing overhead (approximate)
  return n
}

/** How full the input budget is (0..1). Returns null when ctx window unknown. */
export function inputUtilization(used: number, budget: ModelBudgetInfo): number | null {
  const usable = usableInputTokens(budget)
  if (usable === 0) return null
  return Math.min(1, used / usable)
}