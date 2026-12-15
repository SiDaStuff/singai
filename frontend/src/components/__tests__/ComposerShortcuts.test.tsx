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
  it.each(['ctrlKey', 'metaKey'])('sends once with %s + Enter, respecting IME and repeat', (modifier) => {
    const onSend = vi.fn()
    render(<Composer {...base} onSend={onSend} initialPrompt="日本語 🙂" />)
    const input = screen.getByLabelText('Message Sing AI')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', repeat: true })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter', [modifier]: true })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(input).toHaveValue('')
  })

  it('retains text offline and re-enables send when connectivity returns', () => {
    const onSend = vi.fn()
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    try {
      render(<Composer {...base} onSend={onSend} initialPrompt="Keep this" />)
      const input = screen.getByLabelText('Message Sing AI')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(screen.getByRole('status')).toHaveTextContent('offline')
      expect(onSend).not.toHaveBeenCalled()
      expect(input).toHaveValue('Keep this')
      online.mockReturnValue(true)
      fireEvent(window, new Event('online'))
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onSend).toHaveBeenCalledTimes(1)
    } finally { online.mockRestore() }
  })

  it('shows filtered commands from mobile-style input and executes selection', () => {
    const onCommand = vi.fn()
    render(<Composer {...base} onSend={vi.fn()} onCommand={onCommand} />)
    const ta = screen.getByPlaceholderText('Message Sing AI…')
    fireEvent.change(ta, { target: { value: '/comp' } })
    expect(screen.getByTestId('cmd-/compact')).toBeTruthy()
    expect(screen.queryByTestId('cmd-/new')).toBeNull()
    fireEvent.click(screen.getByTestId('cmd-/compact'))
    expect(onCommand).toHaveBeenCalledWith({ kind: 'compact' })
    expect((ta as HTMLTextAreaElement).value).toBe('')
  })

  it('executes a typed command rather than sending it as chat', () => {
    const onCommand = vi.fn()
    const onSend = vi.fn()
    render(<Composer {...base} onSend={onSend} onCommand={onCommand} />)
    const ta = screen.getByPlaceholderText('Message Sing AI…')
    fireEvent.change(ta, { target: { value: '/new' } })
    fireEvent.keyDown(ta, { key: 'Enter' })
    expect(onCommand).toHaveBeenCalledWith({ kind: 'newChat' })
    expect(onSend).not.toHaveBeenCalled()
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
