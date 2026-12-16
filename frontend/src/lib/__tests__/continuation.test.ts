import { describe, expect, it } from 'vitest'
import { shouldSuggestContinuation } from '../continuation'
const localTime = (hour: number, day = 15) => new Date(2026, 11, day, hour)
const away = (now: Date) => now.getTime() - 60 * 60_000

describe('return suggestions', () => {
  it.each([7, 9, 12, 13, 18, 21])('can offer unfinished work at local hour %s', (hour) => {
    const now = localTime(hour)
    expect(shouldSuggestContinuation(now, away(now), null)).toBe(true)
  })
  it.each([0, 6, 11, 14, 17, 22, 23])('stays quiet at local hour %s', (hour) => {
    const now = localTime(hour)
    expect(shouldSuggestContinuation(now, away(now), null)).toBe(false)
  })
  it('requires a real absence and caps suggestions at once per local day', () => {
    const now = localTime(12)
    expect(shouldSuggestContinuation(now, null, null)).toBe(false)
    expect(shouldSuggestContinuation(now, now.getTime() - 5 * 60_000, null)).toBe(false)
    expect(shouldSuggestContinuation(now, away(now), localTime(7).getTime())).toBe(false)
    expect(shouldSuggestContinuation(now, away(now), localTime(9, 14).getTime())).toBe(true)
    expect(shouldSuggestContinuation(now, away(now), now.getTime() + 1)).toBe(false)
  })
})
