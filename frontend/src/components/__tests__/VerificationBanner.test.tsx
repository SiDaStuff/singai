import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { VerificationBanner } from '../VerificationBanner'

const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(),
  resendVerification: vi.fn(),
}))

vi.mock('../../lib/auth', () => ({
  useAuth: mocks.useAuth,
}))

beforeEach(() => {
  sessionStorage.clear()
  mocks.resendVerification.mockReset().mockResolvedValue(undefined)
  mocks.useAuth.mockReturnValue({
    user: { id: 7, role: 'user', email: 'person@example.com', email_verified: false },
    resendVerification: mocks.resendVerification,
  })
})

describe('VerificationBanner', () => {
  it('lets an unverified user resend and dismiss the reminder', async () => {
    const user = userEvent.setup()
    render(<VerificationBanner />)

    expect(screen.getByRole('link', { name: /verify person@example.com/i })).toHaveAttribute('href', '#/verify')
    await user.click(screen.getByRole('button', { name: 'Resend' }))
    expect(mocks.resendVerification).toHaveBeenCalledOnce()
    expect(await screen.findByText('Link sent')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Dismiss verification reminder' }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(sessionStorage.getItem('singai:verification-banner-dismissed:7')).toBe('1')
  })

  it('does not show for verified or guest users', () => {
    const { rerender } = render(<VerificationBanner />)
    mocks.useAuth.mockReturnValue({
      user: { id: 7, role: 'user', email: 'person@example.com', email_verified: true },
      resendVerification: mocks.resendVerification,
    })
    rerender(<VerificationBanner />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    mocks.useAuth.mockReturnValue({
      user: { id: 7, role: 'guest', email: 'guest@example.invalid', email_verified: false },
      resendVerification: mocks.resendVerification,
    })
    rerender(<VerificationBanner />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})
