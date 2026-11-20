// DevStatsPanel component test: renders content-free per-turn stats, shows an
// "interrupted" badge for cut/truncated finishes, and renders nothing for null.
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ThemeProvider } from '../../lib/theme'
import { DevStatsPanel, type TurnStats } from '../DevStatsPanel'

const stats: TurnStats = {
  totalMs: 5340,
  firstEventMs: 400,
  firstDeltaMs: 900,
  deltas: 120,
  outputChars: 480,
  thinkingChars: 60,
  toolEvents: 5,
  passes: 3,
  finishReason: 'stop',
  looksInterrupted: true,
  declaredExecution: true,
  flushMs: 45,
}

function renderPanel(s: TurnStats | null) {
  return render(
    <ThemeProvider><DevStatsPanel stats={s} /></ThemeProvider>,
  )
}

describe('DevStatsPanel', () => {
  it('renders nothing when stats are null', () => {
    const { container } = renderPanel(null)
    expect(container.firstChild).toBeNull()
  })

  it('shows finish reason and marks an interrupted response', () => {
    renderPanel(stats)
    expect(screen.getByText(/stop \(cut mid-sentence\)/)).toBeInTheDocument()
    expect(screen.getByText('interrupted')).toBeInTheDocument()
    expect(screen.getByText('declared')).toBeInTheDocument()
    // Answer speed (480 chars/4 = 120 tok over ~4.4s ≈ 27 tok/s) is computed.
    expect(screen.getByText(/tok\/s/)).toBeInTheDocument()
  })

  it('marks a clean response', () => {
    renderPanel({ ...stats, looksInterrupted: false, finishReason: 'stop' })
    expect(screen.getByText('clean')).toBeInTheDocument()
    expect(screen.getByText('stop')).toBeInTheDocument()
  })
})