import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import App from '../App'
import { emailToken } from '../lib/navigation'

const verify = vi.hoisted(() => ({ email: vi.fn(), refresh: vi.fn() }))
vi.mock('../lib/api', () => ({ authApi: { verifyEmail: verify.email } }))
vi.mock('../lib/auth', () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAuth: () => ({ user: null, loading: false, markVerified: verify.refresh }),
}))

beforeEach(() => { localStorage.clear(); sessionStorage.clear() })

it.each(['/login?google_error=access%5Fdenied', '/#/login?google_error=access%5Fdenied'])('opens %s at the clean sign-in URL', async (entry) => {
  window.history.replaceState(null, '', entry)
  const length = window.history.length
  render(<App />)
  expect(await screen.findByTestId('recovery-notice')).toHaveTextContent('Google sign-in was cancelled')
  expect(window.location.pathname + window.location.search).toBe('/login?google_error=access%5Fdenied')
  expect(window.location.hash).toBe('')
  expect(window.history.length).toBe(length)
})

it('navigates through clean links and responds to Back and Forward', async () => {
  window.history.replaceState(null, '', '/')
  render(<App />)
  fireEvent.click(screen.getByRole('link', { name: 'Sign in' }))
  expect(await screen.findByText('Welcome back')).toBeInTheDocument()
  expect(window.location.pathname).toBe('/login')
  window.history.back()
  expect(await screen.findByRole('link', { name: 'Get started' })).toBeInTheDocument()
  window.history.forward()
  expect(await screen.findByText('Welcome back')).toBeInTheDocument()
})

it.each(['/reset-password#token=a%2Bb', '/reset-password?token=a%2Bb', '/#/reset-password?token=a%2Bb'])('reads %s without leaving the credential in the query', async (entry) => {
  window.history.replaceState(null, '', entry)
  render(<App />)
  expect(await screen.findByLabelText('New password')).toBeInTheDocument()
  expect(emailToken()).toBe('a+b')
  expect(window.location.pathname).toBe('/reset-password')
  expect(window.location.search).toBe('')
})

it('leaves ordinary anchors alone', () => {
  window.history.replaceState(null, '', '/starting?next=verify#details')
  render(<App />)
  expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
  expect(window.location.hash).toBe('#details')
})

it.each(['/verify-email#token=abc', '/#/verify-email?token=abc'])('redeems %s only once in Strict Mode', async entry => {
  window.history.replaceState(null, '', entry)
  verify.email.mockReset().mockResolvedValue(undefined)
  render(<StrictMode><App /></StrictMode>)
  expect(await screen.findByText('Email verified')).toBeInTheDocument()
  expect(verify.email).toHaveBeenCalledExactlyOnceWith('abc')
  expect(window.location.pathname).toBe('/verify-email')
  expect(window.location.search).toBe('')
})

it('shows the Google signup callback error to a signed-out visitor instead of onboarding', async () => {
  window.history.replaceState(null, '', '/register?google_error=google_account_exists')
  render(<App />)
  expect(await screen.findByTestId('recovery-notice')).toHaveTextContent('already have an account')
  expect(screen.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '/login')
  expect(screen.queryByText('Meet your new thinking partner.')).toBeNull()
})

it('allows a signed-out visitor to open email and Google signup with explicit consent', async () => {
  window.history.replaceState(null, '', '/register')
  render(<App />)
  expect(await screen.findByRole('checkbox')).not.toBeChecked()
  expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Create account' })).toBeDisabled()
})

it('links the signed-out root to onboarding, sign in and signup', () => {
  window.history.replaceState(null, '', '/')
  render(<App />)
  expect(screen.getByRole('link', { name: 'Get started' })).toHaveAttribute('href', '/starting')
  expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
  expect(screen.getByRole('link', { name: 'Create account' })).toHaveAttribute('href', '/register')
})

it.each(['starting', 'onboarding'])('supports the public %s route', (route) => {
  window.history.replaceState(null, '', '/' + route)
  render(<App />)
  expect(screen.getByRole('button', { name: 'Start chatting' })).toBeEnabled()
})
