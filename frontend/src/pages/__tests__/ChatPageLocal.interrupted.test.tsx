// Regression tests for the "was this answer interrupted?" heuristic
// (looksInterrupted). These protect against false positives — most importantly
// an answer that ends on an emoji/symbol must be judged COMPLETE, never cut off.
import { describe, it, expect } from 'vitest'
import { looksInterrupted } from '../ChatPageLocal'

describe('looksInterrupted — stream-cut detection', () => {
  it('treats an emoji-terminated answer as COMPLETE (the reported 🛠️ false positive)', () => {
    expect(looksInterrupted('Here is a working summary of the fixes 🛠️')).toBe(false)
  })

  it('treats answers ending on other symbols/emoji as complete', () => {
    expect(looksInterrupted('All set ✅')).toBe(false)
    expect(looksInterrupted('Done — great work 🎉')).toBe(false)
    expect(looksInterrupted('Result is 42 🧠')).toBe(false)
  })

  it('treats terminal punctuation as complete', () => {
    expect(looksInterrupted('That is the answer.')).toBe(false)
    expect(looksInterrupted('Really?')).toBe(false)
    expect(looksInterrupted('Sure!')).toBe(false)
    expect(looksInterrupted('A parenthetical note.)')).toBe(false)
  })

  it('flags a real mid-clause / mid-word cut as interrupted', () => {
    expect(looksInterrupted('The result should be computed with')).toBe(true)
    expect(looksInterrupted('Starting backfill of the')).toBe(true)
    expect(looksInterrupted('The value is')).toBe(true)
  })

  it('treats a short complete answer ending on a content word as complete', () => {
    // Reported false positive: a finished identity answer was flagged as cut.
    expect(looksInterrupted('Kimi K3.1 Pro')).toBe(false)
    expect(looksInterrupted('Result is 42')).toBe(false)
    expect(looksInterrupted('Done')).toBe(false)
  })

  it('does NOT flag a trailing newline or whitespace as interrupted', () => {
    expect(looksInterrupted('All done.\n\n')).toBe(false)
    expect(looksInterrupted('   ')).toBe(false)
    expect(looksInterrupted('')).toBe(false)
  })
})