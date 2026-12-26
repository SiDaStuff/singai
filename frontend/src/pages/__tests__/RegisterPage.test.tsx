import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RegisterPage } from '../RegisterPage'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'

const mocks = vi.hoisted(() => ({
  register: vi.fn(),
  completeOnboarding: vi.fn(),
  refresh: vi.fn(),
  startGoogleAuth: vi.fn(),
}))

vi.mock('../../lib/auth', () => ({
  useAuth: () => ({
    user: { id: 1, role: 'guest' },
    register: mocks.register,
    completeOnboarding: mocks.completeOnboarding,
    refresh: mocks.refresh,
  }),
}))

vi.mock('../../lib/googleAuth', () => ({
  startGoogleAuth: mocks.startGoogleAuth,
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

beforeEach(() => {
  window.history.replaceState(null, '', '#/register')
  localStorage.clear()
  sessionStorage.clear()
  mocks.register.mockReset().mockResolvedValue({ id: 1, role: 'user' })
  mocks.completeOnboarding.mockReset().mockResolvedValue({ id: 1, role: 'user', onboarding_completed: true })
  mocks.refresh.mockReset().mockResolvedValue({ id: 1, role: 'user', onboarding_completed: true })
  mocks.startGoogleAuth.mockReset().mockResolvedValue(null)
})

describe('RegisterPage', () => {
  it('requires a valid email, password, and explicit terms consent', async () => {
    const user = userEvent.setup()
    renderPage()

    expect(screen.getByRole('checkbox')).not.toBeChecked()
    const create = screen.getByRole('button', { name: 'Create account' })
    expect(create).toBeDisabled()

    await user.type(screen.getByLabelText('Email'), 'person@example.com')
    await user.type(screen.getByLabelText('Password'), 'secure-password')
    expect(screen.getByText('Good — that works')).toBeInTheDocument()
    expect(create).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(create).toBeEnabled()
    await user.click(create)

    await waitFor(() => expect(mocks.register).toHaveBeenCalledWith('person@example.com', 'secure-password'))
    await waitFor(() => expect(mocks.completeOnboarding).toHaveBeenCalledWith('balanced', true))
  })

  it('provides a show/hide password toggle without a confirmation field', async () => {
    const user = userEvent.setup()
    renderPage()

    const password = screen.getByLabelText('Password')
    expect(password).toHaveAttribute('type', 'password')
    expect(screen.queryByLabelText(/Confirm password/i)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show password' }))
    expect(password).toHaveAttribute('type', 'text')
    await user.click(screen.getByRole('button', { name: 'Hide password' }))
    expect(password).toHaveAttribute('type', 'password')
  })

  it('requires explicit terms consent before starting Google signup', async () => {
    const user = userEvent.setup()
    renderPage()
    const google = screen.getByRole('button', { name: 'Continue with Google' })
    expect(google).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(google).toBeEnabled()
    await user.click(google)
    await waitFor(() => expect(mocks.startGoogleAuth).toHaveBeenCalledWith('signup', true, 'balanced', undefined))
  })
})


it('shows a Google callback conflict with an actionable sign-in link', () => {
  window.history.replaceState(null, '', '#/register?google_error=google_account_exists')
  renderPage()
  expect(screen.getByTestId('recovery-notice')).toHaveTextContent('already have an account')
  expect(screen.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '#/login')
})

it('explains the consent requirement and blocks even a programmatic email submission without it', async () => {
  renderPage()
  expect(screen.getByText(/To create an account with Google or email/)).toBeInTheDocument()
  expect(screen.getByRole('checkbox')).toBeRequired()
  expect(screen.getByRole('button', { name: 'Continue with Google' }).querySelector('svg')).not.toBeNull()
  fireEvent.submit(document.querySelector('form')!)
  await screen.findByTestId('recovery-notice')
  expect(mocks.register).not.toHaveBeenCalled()
  expect(mocks.startGoogleAuth).not.toHaveBeenCalled()
})
