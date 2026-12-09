import { describe, it, expect } from 'vitest'
import { interruptionReason } from '../ChatPageLocal'

describe('endpoint-authoritative interruption state', () => {
  it('accepts clean completion without inspecting prose, punctuation or task state', () => {
    expect(interruptionReason('stop')).toBeUndefined()
    expect(interruptionReason()).toBeUndefined()
  })

  it('marks only explicit protocol interruptions', () => {
    expect(interruptionReason('length')).toBe('length')
    expect(interruptionReason('incomplete')).toBe('incomplete')
  })
})
