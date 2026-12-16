import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { RecoveryNotice } from '../RecoveryNotice'
import { MessageBubble } from '../MessageBubble'
vi.mock('../Markdown', () => ({ Markdown: ({ content }: { content: string }) => <p>{content}</p> }))

describe('actionable recovery', () => {
  it('explains a guest tool restriction with signup and sign-in actions', () => {
    const retry = vi.fn()
    render(<RecoveryNotice guest code="tools_unavailable" message="The provider requested a tool on a tool-free request." onRetry={retry} />)
    expect(screen.getByTestId('recovery-notice')).toHaveTextContent('guest chats support text only')
    expect(screen.getByRole('link', { name: 'Create account' })).toHaveAttribute('href', '#/register')
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '#/login')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(retry).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('recovery-notice').className).not.toContain('red')
  })
  it('keeps partial answers outside the notice and explains the real reason', () => {
    render(<MessageBubble message={{ id: 'a', role: 'assistant', content: 'Useful partial answer', failed: true, errorCode: 'insufficient_credits', errorMessage: 'This response requires 2 credits.', isGuest: true }} />)
    expect(screen.getByText('Useful partial answer')).toBeInTheDocument()
    expect(screen.getByTestId('recovery-notice')).not.toHaveTextContent('Useful partial answer')
    expect(screen.getByTestId('recovery-notice')).toHaveTextContent('This response requires 2 credits.')
  })
  it('offers verification for verification errors and does not promise signup fixes provider failures', () => {
    const view = render(<RecoveryNotice code="email_not_verified" message="Please verify your email" />)
    expect(screen.getByRole('link', { name: 'Verify email' })).toHaveAttribute('href', '#/verify')
    view.rerender(<RecoveryNotice guest code="provider_error" message="The model is temporarily unavailable." />)
    expect(screen.queryByRole('link', { name: 'Create account' })).toBeNull()
    expect(screen.getByTestId('recovery-notice')).toHaveTextContent('temporarily unavailable')
  })
})
