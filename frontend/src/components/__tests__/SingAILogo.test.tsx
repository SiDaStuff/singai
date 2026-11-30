import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { SingAIMark, SingAILogo, Wordmark, BRAND_GREEN, BRAND_BLUE, BRAND_YELLOW, BRAND_RED } from '../SingAILogo'

describe('Sing AI official logo', () => {
  it('renders an accessible outline sparkle: four brand-color stroke arms, transparent interior', () => {
    const { container } = render(<SingAIMark size={48} />)
    expect(screen.getByRole('img', { name: 'Sing AI' })).toBeInTheDocument()
    const inner = container.innerHTML
    // Exactly four stroke paths (one per arm), all fill="none" (transparent
    // interior), each using one real Sing AI brand color.
    const paths = container.querySelectorAll('path')
    expect(paths.length).toBe(4)
    for (const p of Array.from(paths)) {
      expect(p.getAttribute('fill')).toBe('none')
    }
    for (const hex of [BRAND_GREEN, BRAND_BLUE, BRAND_YELLOW, BRAND_RED]) {
      expect(inner).toContain(hex)
    }
    // No interior fills, clips, or containers.
    expect(container.querySelectorAll('rect, clipPath, circle')).toHaveLength(0)
  })

  it('applies the generating animation class variant and exposes arm wave attributes', () => {
    const { container } = render(<SingAIMark variant="generating" />)
    const svg = container.querySelector('svg')
    expect(svg?.className.baseVal).toContain('singai-generating')
    expect(container.querySelectorAll('path[data-arm]').length).toBe(4)
  })

  it('renders the wordmark separately from the symbol', () => {
    render(<Wordmark />)
    expect(screen.getByText('Sing AI')).toBeInTheDocument()
  })

  it('renders the combined logo with symbol and wordmark', () => {
    render(<SingAILogo />)
    expect(screen.getByRole('img', { name: 'Sing AI' })).toBeInTheDocument()
    expect(screen.getByText('Sing AI')).toBeInTheDocument()
  })
})