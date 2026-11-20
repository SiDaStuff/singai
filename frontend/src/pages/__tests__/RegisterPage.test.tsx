import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RegisterPage } from '../RegisterPage'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'

// Mock the auth hook so we can observe what the form submits.
vi.mock('../../lib/auth', () => ({
  useAuth: () => ({
    register: vi.fn().mockResolvedValue({
      id: 1,
      email: 'x@test.dev',
      username: 'alice',
      role: 'user',
      email_verified: false,
    }),
  }),
}))

function renderPage() {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <RegisterPage onDone={() => {}} />
      </ToastProvider>
    </ThemeProvider>,
  )
}

describe('RegisterPage', () => {
  it('shows a validation error when passwords do not match', async () => {
    const user = userEvent.setup()
    renderPage()

    await user.type(screen.getByLabelText(/Username/), 'alice')
    await user.type(screen.getByLabelText(/Email/), 'a@b.dev')
    await user.type(screen.getByLabelText('Password'), 'password123')
    await user.type(screen.getByLabelText('Confirm password'), 'different123')
    await user.click(screen.getByRole('button', { name: /Create account/i }))

    expect(await screen.findAllByText('Passwords do not match')).not.toHaveLength(0)
  })

  it('requires at least 8 characters', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByLabelText(/Username/), 'alice')
    await user.type(screen.getByLabelText(/Email/), 'a@b.dev')
    await user.type(screen.getByLabelText('Password'), 'short')
    await user.type(screen.getByLabelText('Confirm password'), 'short')
    await user.click(screen.getByRole('button', { name: /Create account/i }))
    expect(await screen.findAllByText(/at least 8 characters/)).not.toHaveLength(0)
  })

  it('rejects a blank username', async () => {
    const user = userEvent.setup()
    renderPage()
    // A whitespace-only value passes the browser's native `required` check but
    // must still be rejected by our trim + validation.
    await user.type(screen.getByLabelText(/Username/), '   ')
    await user.type(screen.getByLabelText(/Email/), 'a@b.dev')
    await user.type(screen.getByLabelText('Password'), 'password123')
    await user.type(screen.getByLabelText('Confirm password'), 'password123')
    await user.click(screen.getByRole('button', { name: /Create account/i }))
    expect(await screen.findAllByText('Username is required')).not.toHaveLength(0)
  })

  it('rejects a username with invalid characters', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(screen.getByLabelText(/Username/), 'bad name!')
    await user.type(screen.getByLabelText(/Email/), 'a@b.dev')
    await user.type(screen.getByLabelText('Password'), 'password123')
    await user.type(screen.getByLabelText('Confirm password'), 'password123')
    await user.click(screen.getByRole('button', { name: /Create account/i }))
    expect(await screen.findAllByText(/may only contain letters/i)).not.toHaveLength(0)
  })
})