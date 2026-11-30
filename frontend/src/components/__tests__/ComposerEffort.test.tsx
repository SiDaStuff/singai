import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Composer } from '../Composer'

// The model dropdown is now a combined panel: Auto variant (auto/strong/fast)
// with explainers, effort (Low/Med/High/Ultra), and the model list. Selecting a
// variant / effort persists it and passes it through on send.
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

  it('exposes the three Auto variants with explainers', async () => {
    renderComposer(() => {})
    openPanel()
    expect(screen.getByTestId('variant-auto')).toBeInTheDocument()
    expect(screen.getByTestId('variant-strong')).toBeInTheDocument()
    expect(screen.getByTestId('variant-fast')).toBeInTheDocument()
    // Explainers describe what each variant prioritises.
    expect(screen.getByText(/balances speed, strength and reliability/i)).toBeInTheDocument()
    expect(screen.getByText(/prioritizes quality & capability/i)).toBeInTheDocument()
    expect(screen.getByText(/prioritizes speed and reliability/i)).toBeInTheDocument()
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

    // Pick Strong variant + High effort, then send.
    openPanel()
    fireEvent.click(screen.getByTestId('variant-strong'))
    fireEvent.click(screen.getByTestId('effort-high'))
    // Close the panel before sending.
    fireEvent.click(screen.getByTestId('model-select-toggle'))
    await typeAndSubmit('analyse this deeply')
    expect(onSend).toHaveBeenLastCalledWith('analyse this deeply', 'high', 'strong', undefined)
  })

  it('shows the active variant + effort in the trigger label', async () => {
    renderComposer(() => {})
    openPanel()
    fireEvent.click(screen.getByTestId('variant-fast'))
    fireEvent.click(screen.getByTestId('model-select-toggle'))
    // Trigger label reflects the Auto Fast variant.
    expect(screen.getByTestId('model-select-toggle')).toHaveTextContent(/Auto · Fast/i)
  })
})