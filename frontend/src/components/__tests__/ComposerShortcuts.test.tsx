import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Composer } from '../Composer'

const models = [{ id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text'] }]
const base = {
  models,
  model: 'auto',
  onModelChange: () => {},
  onStop: () => {},
  streaming: false,
  limits: null,
}

describe('Composer shortcuts + /commands', () => {
  it("types '/' at the start to open the command menu and pre-fills a command prompt", () => {
    const onSend = vi.fn()
    render(<Composer {...base} onSend={onSend} />)

    const ta = screen.getByPlaceholderText('Message Sing AI…')
    fireEvent.focus(ta)
    fireEvent.keyDown(ta, { key: '/', ctrlKey: false, metaKey: false, altKey: false })

    // The command menu appears.
    expect(screen.getByTestId('cmd-menu')).toBeTruthy()
    // Click /summarize.
    fireEvent.click(screen.getByTestId('cmd-/summarize'))
    // The composer is pre-filled with the summarize prompt.
    expect((ta as HTMLTextAreaElement).value).toContain('Summarize our conversation')
  })

  it('Esc stops generation when streaming', () => {
    const onStop = vi.fn()
    render(<Composer {...base} onSend={() => {}} onStop={onStop} streaming />)
    const ta = screen.getByPlaceholderText('Message Sing AI…')
    fireEvent.keyDown(ta, { key: 'Escape' })
    expect(onStop).toHaveBeenCalled()
  })

  it('shows shortcut hints in the footer', () => {
    render(<Composer {...base} onSend={() => {}} />)
    expect(screen.getByText(/Ctrl\+Enter/)).toBeTruthy()
    expect(screen.getByText(/Shift\+Enter/)).toBeTruthy()
  })
})