// Model-aware context budgeting (Part 1).
//
// Given a model's catalog capabilities (context window, max output tokens), this
// computes how many input tokens we can safely use, and estimates the cost of a
// piece of conversation context (messages, tool messages, summaries, images).
//
// Token accounting is approximate, not a tokenizer. Combine a word/subword
// heuristic with a character floor so dense source code and encoded text cannot
// look nearly free. The context indicator must not claim calibrated accuracy.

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

/**
 * Estimate tokens using a word/subword heuristic calibrated against modern LLM
 * tokenizers (GPT-4, Claude). This is more accurate than simple character division:
 *
 * - English prose: ~1.3 tokens per word, ~0.75 tokens per word for common words
 * - Code: ~1.5 tokens per word (camelCase, symbols count as separate tokens)
 * - CJK characters: ~1 token each (no word boundaries)
 * - Punctuation: ~0.5-1 token per mark (often merged with adjacent text)
 *
 * Conservative: we round up and add overhead for JSON framing when present.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0

  // Count CJK characters (each is roughly 1 token in most tokenizers)
  const cjkChars = (text.match(/[一-鿿぀-ゟ゠-ヿ가-힯]/g) || []).length

  // Remove CJK for word counting
  const nonCjk = text.replace(/[一-鿿぀-ゟ゠-ヿ가-힯]/g, ' ')

  // Count words (split on whitespace and punctuation boundaries)
  const words = nonCjk.split(/[\s]+/).filter(w => w.length > 0)

  // Estimate tokens per word based on content type:
  // - Short common words (a, the, is): ~0.5-1 token
  // - Medium words (function, example): ~1 token
  // - Long/technical words (implementation): ~1.5-2 tokens
  // - Code identifiers (camelCase): count subwords
  let wordTokens = 0
  for (const word of words) {
    if (word.length === 0) continue

    // Count camelCase/snake_case subwords
    const subwords = word.split(/(?=[A-Z])|_|-/).filter(s => s.length > 0)
    const subwordCount = subwords.length

    // Estimate based on word length and structure
    if (subwordCount > 1) {
      // camelCase/snake_case: each subword is roughly 0.75-1 token
      wordTokens += subwordCount * 0.85
    } else if (word.length <= 3) {
      // Short words often merge with punctuation: ~0.6 tokens
      wordTokens += 0.6
    } else if (word.length <= 6) {
      // Medium words: ~1 token
      wordTokens += 1
    } else if (word.length <= 10) {
      // Longer words: ~1.3 tokens
      wordTokens += 1.3
    } else {
      // Very long words: ~1.5+ tokens (often split by tokenizer)
      wordTokens += 1.5 + (word.length - 10) * 0.08
    }
  }

  // Count special tokens (punctuation, brackets, operators)
  const specialChars = (nonCjk.match(/[^\w\s]/g) || []).length
  const specialTokens = specialChars * 0.5 // Most punctuation merges, some standalone

  // JSON structure overhead if detected
  const jsonOverhead = (text.includes('{"') || text.includes('": ')) ? 20 : 0

  // Final estimate with 5% safety margin
  const raw = cjkChars + wordTokens + specialTokens + jsonOverhead
  return Math.max(1, Math.ceil(raw * 1.05), Math.ceil(text.length / 3.4))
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
    reservedOutput = Math.max(1, reservedOutput)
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