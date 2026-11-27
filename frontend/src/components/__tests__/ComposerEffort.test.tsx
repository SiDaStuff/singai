import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Composer } from '../Composer'

// The composer's effort selector must expose all four modes and pass the selected
// mode through as `thinking_level` so the backend applies the right effort strategy.
const models = [
  { id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text'] as string[] },
]

function renderComposer(onSend: (c: string, level: string, a?: unknown[]) => void) {
  return render(
    <Composer
      models={models}
      model="auto"
      onModelChange={() => {}}
      onSend={onSend as never}
      onStop={() => {}}
      streaming={false}
      limits={null}
    />,
  )
}

// In jsdom, the effort buttons are rendered with their visible labels.
async function typeAndSubmit(text: string) {
  const ta = screen.getByPlaceholderText(/Message Sing AI/)
  fireEvent.change(ta, { target: { value: text } })
  fireEvent.click(screen.getByTitle('Send'))
}

describe('Composer effort selector', () => {
  beforeEach(() => vi.clearAllMocks())

  it('shows Low, Medium, High and Ultra effort modes', () => {
    renderComposer(() => {})
    expect(screen.getByRole('button', { name: /low/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /medium/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /high/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /ultra/i })).toBeInTheDocument()
    // The selector explains the modes in a tooltip.
    expect(
      screen.getByTitle(/Effort mode — how thoroughly the agent works/i),
    ).toBeInTheDocument()
  })

  it('defaults to low and passes the selected mode through on send', async () => {
    const onSend = vi.fn()
    renderComposer(onSend)
    await typeAndSubmit('hello')
    // Default effort is Low (fast, minimal tool use).
    expect(onSend).toHaveBeenCalledWith('hello', 'low', undefined)
  })

  it('passes low and ultra effort through when selected', async () => {
    const onSend = vi.fn()
    renderComposer(onSend)

    // Select Low, send.
    fireEvent.click(screen.getByRole('button', { name: /^low/i }))
    await typeAndSubmit('quick math')
    expect(onSend).toHaveBeenLastCalledWith('quick math', 'low', undefined)

    // Select Ultra, send.
    fireEvent.click(screen.getByRole('button', { name: /^ultra/i }))
    await typeAndSubmit('build a report')
    expect(onSend).toHaveBeenLastCalledWith('build a report', 'ultra', undefined)
  })
})