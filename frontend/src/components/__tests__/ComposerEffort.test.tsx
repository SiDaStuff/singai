import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Composer } from '../Composer'

// The model panel offers model selection and effort. Routing stays automatic.
const models = [
  { id: 1, display_name: 'auto', full_id: 'auto', input_modalities: ['text'] as string[] },
]

function renderComposer(onSend: (c: string, level: string, v: string, a?: unknown[]) => void) {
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

async function typeAndSubmit(text: string) {
  const ta = screen.getByPlaceholderText(/Message Sing AI/)
  fireEvent.change(ta, { target: { value: text } })
  fireEvent.click(screen.getByTitle('Send'))
}

function openPanel() {
  fireEvent.click(screen.getByTestId('model-select-toggle'))
}

describe('Composer model panel (variant + effort + model)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('offers one Auto choice without routing variants', () => {
    localStorage.setItem('singai:autovariant', 'strong')
    renderComposer(() => {})
    openPanel()
    expect(screen.queryByTestId('variant-auto')).not.toBeInTheDocument()
    expect(screen.queryByTestId('variant-strong')).not.toBeInTheDocument()
    expect(screen.queryByTestId('variant-fast')).not.toBeInTheDocument()
    expect(screen.getByTestId('model-select-toggle')).toHaveTextContent('Auto')
    localStorage.removeItem('singai:autovariant')
  })

  it('exposes the four effort modes inside the panel', async () => {
    renderComposer(() => {})
    openPanel()
    expect(screen.getByTestId('effort-low')).toBeInTheDocument()
    expect(screen.getByTestId('effort-medium')).toBeInTheDocument()
    expect(screen.getByTestId('effort-high')).toBeInTheDocument()
    expect(screen.getByTestId('effort-ultra')).toBeInTheDocument()
  })

  it('defaults to auto variant + low effort, and passes both through on send', async () => {
    const onSend = vi.fn()
    renderComposer(onSend)
    await typeAndSubmit('hello')
    // Default: auto variant, low effort.
    expect(onSend).toHaveBeenCalledWith('hello', 'low', 'auto', undefined)
  })

  it('passes a selected variant and effort through on send', async () => {
    const onSend = vi.fn()
    renderComposer(onSend)

    // The coordinator routes automatically; effort remains a user choice.
    openPanel()
    fireEvent.click(screen.getByTestId('effort-high'))
    // Close the panel before sending.
    fireEvent.click(screen.getByTestId('model-select-toggle'))
    await typeAndSubmit('analyse this deeply')
    expect(onSend).toHaveBeenLastCalledWith('analyse this deeply', 'high', 'auto', undefined)
  })

  it('ignores a saved legacy variant when sending', async () => {
    localStorage.setItem('singai:autovariant', 'fast')
    const onSend = vi.fn()
    renderComposer(onSend)
    await typeAndSubmit('hello')
    expect(onSend).toHaveBeenCalledWith('hello', 'low', 'auto', undefined)
    localStorage.removeItem('singai:autovariant')
  })
})