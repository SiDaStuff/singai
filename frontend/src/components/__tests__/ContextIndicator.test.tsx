import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ContextIndicator, type ContextIndicatorData } from '../ContextIndicator'

const unknownContext: ContextIndicatorData = {
  used: 1200,
  capacity: 0,
  reservedOutput: 0,
  unknown: true,
  summarized: false,
  approximate: true,
}

describe('ContextIndicator', () => {
  it('hides the indicator when context capacity is unknown and nothing was summarized', () => {
    const { container } = render(<ContextIndicator data={unknownContext} />)

    expect(container.firstChild).toBeNull()
    expect(screen.queryByText(/context n\/a/i)).not.toBeInTheDocument()
  })

  it('keeps a visible summary status when capacity is unknown', () => {
    render(<ContextIndicator data={{ ...unknownContext, summarized: true }} />)

    expect(screen.getByRole('button', { name: /context summarized/i })).toBeInTheDocument()
  })
})
