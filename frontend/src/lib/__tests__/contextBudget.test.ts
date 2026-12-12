// Part 1 tests: model-aware context budgeting — usable input honors the context
// window, reserves output, subtracts the safety margin, and is approximate unless
// an exact tokenizer exists.
import { describe, it, expect } from 'vitest'
import { inputBudget, usableInputTokens, estimateTokens, segmentTokens, inputUtilization, hasExactTokenizer } from '../contextBudget'

describe('context budget', () => {
  it('reserves output + safety margin so input never fills the whole window', () => {
    const model = { context_window: 128_000, max_output_tokens: 4000, full_id: 'auto' }
    const b = inputBudget(model)
    expect(b.contextWindow).toBe(128_000)
    expect(b.reservedOutput).toBe(4000)
    expect(b.safetyMargin).toBeGreaterThan(0)
    const usable = usableInputTokens(b)
    expect(usable).toBe(128_000 - 4000 - b.safetyMargin)
    // Never use the full window for input.
    expect(usable).toBeLessThan(128_000)
  })

  it('caps output reservation so input is not starved', () => {
    const model = { context_window: 16_000, max_output_tokens: 12_000, full_id: 'auto' }
    const b = inputBudget(model)
    // Max output is 12k but window is small → reserved output is capped.
    expect(b.reservedOutput).toBeLessThan(12_000)
    expect(usableInputTokens(b)).toBeGreaterThan(0)
  })

  it('treats output reservation as a floor when the model has no max output', () => {
    const model = { context_window: 32_000, max_output_tokens: null, full_id: 'auto' }
    const b = inputBudget(model, { minOutputReserve: 1024 })
    expect(b.reservedOutput).toBe(1024)
  })

  it('a missing context window means unknown (0 usable, utilization null)', () => {
    const b = inputBudget({ context_window: null, max_output_tokens: 1000, full_id: 'x' })
    expect(b.contextWindow).toBe(0)
    expect(usableInputTokens(b)).toBe(0)
    expect(inputUtilization(100, b)).toBeNull()
  })

  it('token estimates are rough, non-zero for text, and grow with length', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('hello world')).toBeGreaterThan(0)
    expect(estimateTokens('a'.repeat(1000))).toBeGreaterThan(estimateTokens('a'.repeat(100)))
  })

  it('does not grossly underestimate dense code, identifiers, or encoded text', () => {
    for (const text of ['a'.repeat(4000), 'const x=foo(bar);'.repeat(300), 'aGVsbG93b3JsZA=='.repeat(250)]) {
      expect(estimateTokens(text)).toBeGreaterThanOrEqual(Math.ceil(text.length / 3.4))
    }
  })

  it('keeps usable input for small context windows', () => {
    const b = inputBudget({ context_window: 1024, max_output_tokens: 256 })
    expect(b.reservedOutput).toBeLessThanOrEqual(256)
    expect(usableInputTokens(b)).toBeGreaterThan(0)
  })

  it('image references add conservative image token cost', () => {
    const t = segmentTokens({ content: 'here is a photo', images: 1 })
    expect(t).toBeGreaterThan(segmentTokens({ content: 'here is a photo' }))
  })

  it('no exact tokenizer is claimed yet (approximate accounting is honest)', () => {
    expect(hasExactTokenizer('auto')).toBe(false)
    expect(hasExactTokenizer('logfare/flux-2-dev')).toBe(false)
  })

  it('utilization is a fraction of the usable budget', () => {
    const b = inputBudget({ context_window: 8000, max_output_tokens: 100, full_id: 'x' })
    const usable = usableInputTokens(b)
    expect(usable).toBeGreaterThan(0)
    const u = inputUtilization(usable / 2, b)
    expect(u).toBeCloseTo(0.5, 1)
  })
})