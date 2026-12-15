import { describe, expect, it } from 'vitest'
import { attachmentPrompts, suggestedPrompts } from '../suggestions'

describe('contextual suggestions', () => {
  it('uses the chosen use case and project context', () => {
    expect(suggestedPrompts('Study')).toContain('Quiz me on a topic I am studying')
    expect(suggestedPrompts('Writing')).toContain('Improve the clarity of my draft')
    expect(suggestedPrompts('Work', 'My project')[0]).toContain('My project')
    expect(suggestedPrompts('unknown')).toEqual(suggestedPrompts('Work'))
  })
  it('offers actions appropriate to the attachment', () => {
    expect(attachmentPrompts({ name: 'photo.png', mime: 'image/png' })[0]).toBe('Describe this image')
    expect(attachmentPrompts({ name: 'main.tsx', mime: 'text/plain' })[0]).toBe('Explain this code')
    expect(attachmentPrompts({ name: 'report.pdf', mime: 'application/pdf' })[0]).toBe('Summarize this document')
  })
})
