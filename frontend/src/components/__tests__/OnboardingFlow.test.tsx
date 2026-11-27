import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OnboardingFlow, ONBOARDING_STEP_SECONDS } from '../OnboardingFlow'

const completeOnboarding = vi.fn()

vi.mock('../../lib/auth', () => ({
  useAuth: () => ({
    user: {
      id: 1,
      email: 'new@test.dev',
      username: 'newuser',
      name: 'New User',
      role: 'user',
      personality: 'balanced',
      personalization_enabled: true,
    },
    completeOnboarding,
  }),
}))

beforeEach(() => {
  // shouldAdvanceTime lets userEvent's internal setTimeout(0) bookkeeping tick
  // under fake timers; without it the first click await deadlocks the test.
  vi.useFakeTimers({ shouldAdvanceTime: true })
  completeOnboarding.mockReset()
  completeOnboarding.mockResolvedValue({})
})

afterEach(() => {
  vi.useRealTimers()
})

/** Advance fake time inside act so React processes the interval updates. */
function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

describe('OnboardingFlow dwell gate', () => {
  it('blocks advancing until the minimum dwell time has elapsed on every step', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<OnboardingFlow />)

    // Step 1: even with the terms accepted, Continue stays disabled until 7s.
    await user.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled()
    expect(screen.getByTestId('onboarding-dwell')).toHaveTextContent('Read for')

    advance((ONBOARDING_STEP_SECONDS - 1) * 1000)
    expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled()

    advance(1000)
    expect(screen.getByRole('button', { name: /Continue/i })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: /Continue/i }))

    // Step 2: the timer restarts, so an immediate Continue is blocked again.
    expect(screen.getByText('How Sing AI works')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled()
    advance(ONBOARDING_STEP_SECONDS * 1000)
    await user.click(screen.getByRole('button', { name: /Continue/i }))

    // Step 3 (personality): same gate.
    expect(screen.getByText('Choose a personality')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled()
    advance(ONBOARDING_STEP_SECONDS * 1000)
    await user.click(screen.getByRole('button', { name: /Continue/i }))

    // Step 4 (personalization): Finish setup is gated too, and only completes
    // after the dwell has elapsed.
    expect(screen.getByText('Personalization')).toBeInTheDocument()
    const finish = screen.getByRole('button', { name: /Finish setup/i })
    expect(finish).toBeDisabled()
    await user.click(finish)
    expect(completeOnboarding).not.toHaveBeenCalled()

    advance(ONBOARDING_STEP_SECONDS * 1000)
    await user.click(screen.getByRole('button', { name: /Finish setup/i }))
    expect(completeOnboarding).toHaveBeenCalledWith('balanced', true)
  })

  it('restarts the dwell timer when going Back to a previous step', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<OnboardingFlow />)

    await user.click(screen.getByRole('checkbox'))
    advance(ONBOARDING_STEP_SECONDS * 1000)
    await user.click(screen.getByRole('button', { name: /Continue/i }))
    expect(screen.getByText('How Sing AI works')).toBeInTheDocument()

    // Going Back returns to step 1 with a fresh 7s gate.
    await user.click(screen.getByRole('button', { name: /Back/i }))
    expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled()
    expect(screen.getByTestId('onboarding-dwell')).toHaveTextContent('Read for')
  })
})
