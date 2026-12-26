import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AccuracyInfo, ContextIndicator, type ContextIndicatorData } from '../ContextIndicator'

const unknownContext: ContextIndicatorData = {
  used: 1200,
  capacity: 0,
  reservedOutput: 0,
  unknown: true,
  summarized: false,
  approximate: true,
}

describe('ContextIndicator', () => {
  it('keeps compaction accessible without inventing a percentage for unknown capacity', async () => {
    const user = userEvent.setup()
    const compact = vi.fn()
    render(<ContextIndicator data={{ ...unknownContext, summarized: true }} onCompact={compact} />)
    await user.click(screen.getByRole('button', { name: /Context usage.*Unknown capacity/ }))
    expect(screen.getByText('Summarized')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Compact now' }))
    expect(compact).toHaveBeenCalledOnce()
  })

  it('shows known usage, blocks compaction while busy and dismisses on Escape', async () => {
    const user = userEvent.setup()
    const data = { ...unknownContext, unknown: false, capacity: 4000 }
    render(<ContextIndicator data={data} onCompact={vi.fn()} compacting />)
    const trigger = screen.getByRole('button', { name: /Context usage.*30%/ })
    await user.click(trigger)
    expect(screen.getByText('Estimated input')).toBeVisible()
    expect(screen.getByText('Compacting…')).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(screen.queryByText('Estimated input')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('shows accuracy guidance on click and dismisses on outside click', async () => {
    const user = userEvent.setup()
    render(<AccuracyInfo />)
    await user.click(screen.getByRole('button', { name: 'AI accuracy information' }))
    expect(screen.getByText(/Check important facts, dates and numbers/)).toBeVisible()
    await user.click(document.body)
    expect(screen.queryByText(/Check important facts, dates and numbers/)).toBeNull()
    expect(screen.getByText(/Sing AI can make mistakes/)).toBeVisible()
  })
})
