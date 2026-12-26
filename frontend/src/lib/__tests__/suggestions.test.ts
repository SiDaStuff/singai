import { describe, expect, it } from 'vitest'
import { attachmentPrompts, suggestedPrompts } from '../suggestions'

describe('contextual suggestions', () => {
  it('offers general prompts or project-specific examples', () => {
    expect(suggestedPrompts()).toContain('Help me write something')
    expect(suggestedPrompts('My project')[0]).toContain('My project')
  })
  it('offers actions appropriate to the attachment', () => {
    expect(attachmentPrompts({ name: 'photo.png', mime: 'image/png' })[0]).toBe('Describe this image')
    expect(attachmentPrompts({ name: 'main.tsx', mime: 'text/plain' })[0]).toBe('Explain this code')
    expect(attachmentPrompts({ name: 'report.pdf', mime: 'application/pdf' })[0]).toBe('Summarize this document')
  })
})
