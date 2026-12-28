import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ chatLoads: 0, adminLoads: 0, loading: false }))
vi.mock('../../../../workspace/src/lib/auth', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
  useAuth: () => ({
    loading: state.loading,
    user: { id: 1, username: 'test', onboarding_completed: true, email_verified: true },
  }),
}))
vi.mock('../../../../workspace/src/lib/theme', () => ({
  ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
  useTheme: () => ({ theme: 'light', toggle: () => {} }),
}))
vi.mock('../../../../workspace/src/lib/toast', () => ({ ToastProvider: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('../../../../workspace/src/lib/confirm', () => ({ ConfirmProvider: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('../../../../workspace/src/pages/ChatPageLocal', () => {
  state.chatLoads += 1
  return { ChatPageLocal: () => <div>local chat screen</div> }
})
vi.mock('../../../../workspace/src/pages/AdminPage', () => {
  state.adminLoads += 1
  return { AdminPage: () => <div>admin screen</div> }
})
import App from '../../../../workspace/src/App'

beforeEach(() => {
  vi.stubGlobal('__TAURI_INTERNALS__', {})
  window.history.replaceState(null, '', '/#/admin')
  state.loading = false
})
afterEach(() => vi.unstubAllGlobals())

describe('desktop startup route loading', () => {
  it('an admin deep link does not import or mount the chat engine first', async () => {
    render(<App />)
    expect(await screen.findByText('admin screen')).toBeInTheDocument()
    expect(window.location.hash).toBe('#/admin')
    expect(state.adminLoads).toBe(1)
    expect(state.chatLoads).toBe(0)
  })

  it('auth loading does not initialize heavy routes', async () => {
    state.loading = true
    window.location.hash = '#/'
    const { rerender } = render(<App />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading')
    expect(state.chatLoads).toBe(0)
    state.loading = false
    rerender(<App />)
    await waitFor(() => expect(screen.getByText('local chat screen')).toBeInTheDocument())
    expect(state.chatLoads).toBe(1)
  })
})
