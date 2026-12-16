import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import App from '../App'

vi.mock('../lib/auth', () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAuth: () => ({ user: null, loading: false }),
}))

beforeEach(() => { localStorage.clear(); sessionStorage.clear() })

it('shows the Google signup callback error to a signed-out visitor instead of onboarding', async () => {
  window.history.replaceState(null, '', '#/register?google_error=google_account_exists')
  render(<App />)
  expect(await screen.findByTestId('recovery-notice')).toHaveTextContent('already have an account')
  expect(screen.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '#/login')
  expect(screen.queryByText('Meet your new thinking partner.')).toBeNull()
})

it('allows a signed-out visitor to open email and Google signup with explicit consent', async () => {
  window.history.replaceState(null, '', '#/register')
  render(<App />)
  expect(await screen.findByRole('checkbox')).not.toBeChecked()
  expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Create account' })).toBeDisabled()
})
