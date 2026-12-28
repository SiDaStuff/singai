import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { OnboardingFlow } from '../OnboardingFlow'

const mocks = vi.hoisted(() => ({
  user: null as null | { id: number; role: string; personalization_enabled: boolean; onboarding_completed: boolean },
  createGuestSession: vi.fn(), updateProfile: vi.fn(), completeOnboarding: vi.fn(), setSettings: vi.fn(),
}))
vi.mock('../../lib/auth', () => ({ useAuth: () => mocks }))
vi.mock('../../lib/storage/settings', () => ({ setSettings: mocks.setSettings }))

beforeEach(() => {
  localStorage.clear()
  window.history.replaceState(null, '', '/starting')
  mocks.user = null
  vi.clearAllMocks()
  mocks.createGuestSession.mockResolvedValue({ id: 42, role: 'guest', personalization_enabled: true })
  mocks.setSettings.mockResolvedValue({})
})
const setup = (loading = false) => render(<ThemeProvider><OnboardingFlow authLoading={loading} /></ThemeProvider>)

it('does not create a guest while resolving a returning session', () => {
  setup(true)
  expect(screen.getByRole('button', { name: /Checking your session/i })).toBeDisabled()
  expect(mocks.createGuestSession).not.toHaveBeenCalled()
})

it('offers a single setup page with optional name and appearance and opens a blank chat', async () => {
  const visitor = userEvent.setup()
  localStorage.setItem('singai:assistant:setup', JSON.stringify({ personality: 'creative', useCase: 'Study' }))
  setup()
  expect(screen.queryByText(/Personality|What will you use it for/i)).toBeNull()
  const field = screen.getByRole('textbox')
  await visitor.clear(field)
  await visitor.type(field, 'Nova')
  await visitor.click(screen.getByRole('button', { name: 'Dark' }))
  await visitor.click(screen.getByRole('switch'))
  await visitor.click(screen.getByRole('button', { name: 'Start chatting' }))
  await waitFor(() => expect(window.location.pathname).toBe('/chat'))
  expect(mocks.setSettings).toHaveBeenCalledWith('42', { assistantName: 'Nova', accentColor: '#5b3df5', theme: 'dark' })
  expect(mocks.updateProfile).toHaveBeenCalledWith({ personalization_enabled: false })
  expect(mocks.createGuestSession).toHaveBeenCalledWith('balanced')
  expect(localStorage.getItem('singai:assistant:setup')).not.toMatch(/personality|useCase/)
})

it('retains an existing account and its privacy choice on reopening setup', async () => {
  window.history.replaceState(null, '', '/starting?from=settings')
  mocks.user = { id: 71, role: 'user', personalization_enabled: false, onboarding_completed: true }
  setup()
  expect(screen.getByRole('switch')).not.toBeChecked()
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  expect(mocks.setSettings).toHaveBeenCalledWith('71', expect.objectContaining({ assistantName: 'Sing' }))
  expect(mocks.createGuestSession).not.toHaveBeenCalled()
  expect(mocks.updateProfile).not.toHaveBeenCalled()
  expect(mocks.completeOnboarding).not.toHaveBeenCalled()
})

it('requires explicit consent for accounts that have not completed registration', async () => {
  mocks.user = { id: 71, role: 'user', personalization_enabled: false, onboarding_completed: false }
  setup()
  const start = screen.getByRole('button', { name: 'Start chatting' })
  expect(start).toBeDisabled()
  await userEvent.click(screen.getByRole('checkbox'))
  await userEvent.click(start)
  expect(mocks.completeOnboarding).toHaveBeenCalledWith('balanced', false)
})

it('can retry after a failed start and accepts defaults without any interaction', async () => {
  mocks.createGuestSession.mockRejectedValueOnce(new Error('Offline'))
  setup()
  await userEvent.click(screen.getByRole('button', { name: 'Start chatting' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Offline')
  await userEvent.click(screen.getByRole('button', { name: 'Start chatting' }))
  await waitFor(() => expect(window.location.pathname).toBe('/chat'))
})

it('respects a disabled preference that arrives after the first render', async () => {
  const { rerender } = setup(true)
  mocks.user = { id: 71, role: 'user', personalization_enabled: false, onboarding_completed: true }
  rerender(<ThemeProvider><OnboardingFlow /></ThemeProvider>)
  expect(screen.getByRole('switch')).not.toBeChecked()
  await userEvent.click(screen.getByRole('button', { name: 'Start chatting' }))
  expect(mocks.updateProfile).not.toHaveBeenCalled()
})
