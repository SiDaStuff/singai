import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OnboardingFlow } from '../OnboardingFlow'

const mocks = vi.hoisted(() => ({
  createGuestSession: vi.fn(),
  setSettings: vi.fn(),
}))

vi.mock('../../lib/auth', () => ({
  useAuth: () => ({ createGuestSession: mocks.createGuestSession }),
}))

vi.mock('../../lib/storage/settings', () => ({
  setSettings: mocks.setSettings,
}))

beforeEach(() => {
  localStorage.clear()
  window.location.hash = ''
  mocks.createGuestSession.mockReset().mockResolvedValue({ id: 42, role: 'guest' })
  mocks.setSettings.mockReset().mockResolvedValue({})
})

describe('OnboardingFlow', () => {
  it('keeps start actions disabled while checking a returning session', async () => {
    render(<OnboardingFlow authLoading />)

    const start = screen.getByRole('button', { name: /Checking your session/i })
    expect(start).toBeDisabled()
    await userEvent.click(start)
    expect(mocks.createGuestSession).not.toHaveBeenCalled()
  })

  it('lets a demo prompt unlock progress, then builds and saves the selected assistant locally', async () => {
    const user = userEvent.setup()
    render(<OnboardingFlow />)

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '12')
    const build = screen.getByRole('button', { name: /Build your assistant/i })
    expect(build).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'What can you do?' }))
    expect(build).toBeEnabled()
    expect(await screen.findByText(/I can help you think through questions/)).toBeInTheDocument()
    await user.click(build)

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')
    expect(screen.getByText('Setup 25% — your assistant is taking shape.')).toBeInTheDocument()
    expect(screen.getByText('Most people choose Balanced')).toBeInTheDocument()
    expect(screen.getByText('Clear, direct and helpful.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Creative/i }))
    expect(await screen.findByText(/series of small wins/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Continue/i }))

    expect(screen.getByRole('textbox', { name: 'Assistant name' })).toHaveValue('Sing')
    expect(screen.getByRole('button', { name: 'Work' })).toHaveAttribute('aria-pressed', 'true')
    await user.clear(screen.getByRole('textbox', { name: 'Assistant name' }))
    await user.type(screen.getByRole('textbox', { name: 'Assistant name' }), 'Nova')
    await user.click(screen.getByRole('button', { name: 'Teal accent' }))
    await user.click(screen.getByRole('button', { name: 'Study' }))
    expect(document.documentElement.style.getPropertyValue('--color-brand-600')).toBe('#0f9f8f')
    await user.click(screen.getByRole('button', { name: /Continue/i }))

    expect(screen.getByRole('heading', { name: 'Meet Nova' })).toBeInTheDocument()
    expect(screen.getByText('Creative')).toBeInTheDocument()
    expect(screen.getByText('Study')).toBeInTheDocument()
    expect(screen.getByText(/Chats and settings stay in this browser/)).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
    await user.click(screen.getByRole('button', { name: 'Start chatting' }))

    await waitFor(() => expect(mocks.setSettings).toHaveBeenCalledWith('42', {
      assistantName: 'Nova',
      assistantPersonality: 'creative',
      accentColor: '#0f9f8f',
      useCase: 'Study',
    }))
    expect(mocks.createGuestSession).toHaveBeenCalledWith('creative')
    expect(window.location.hash).toContain('Introduce%20yourself%20as%20Nova')
    expect(window.location.hash).toContain('onboarding=1')
    expect(window.location.hash).toContain('Do%20not%20call%20me%20Guest')
  })

  it('provides a short scripted response for the demo suggestions', async () => {
    const user = userEvent.setup()
    render(<OnboardingFlow />)

    await user.click(screen.getByRole('button', { name: 'Explain quantum computing simply' }))
    expect(await screen.findByText(/A regular bit is like a switch/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Build your assistant/i })).toBeEnabled()
  })
})


it('opens a real empty chat directly with the default settings', async () => {
  render(<OnboardingFlow />)
  await userEvent.click(screen.getByRole('button', { name: 'Start chatting now' }))
  await waitFor(() => expect(window.location.hash).toBe('#/chat'))
  expect(mocks.createGuestSession).toHaveBeenCalledWith('balanced')
  expect(mocks.setSettings).toHaveBeenCalledWith('42', expect.objectContaining({ useCase: 'Work' }))
})
