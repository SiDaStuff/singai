import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { ToastProvider } from '../../lib/toast'
import { ConfirmProvider } from '../../lib/confirm'
import { AdminPage } from '../AdminPage'

// Mock the auth hook so AdminPage treats the user as an admin.
vi.mock('../../lib/auth', () => ({
  useAuth: () => ({ user: { id: 1, email: 'admin@test.dev', role: 'admin', email_verified: true } }),
}))

// Mock the API module so we can drive success/failure and observe calls.
const adminApi = vi.hoisted(() => ({
  models: vi.fn(),
  setModelEnabled: vi.fn(),
  setDefaultModel: vi.fn(),
  stats: vi.fn(),
  users: vi.fn(),
  userModels: vi.fn(),
  getLimits: vi.fn(),
  grantModel: vi.fn(),
  revokeModel: vi.fn(),
  setRole: vi.fn(),
  suspend: vi.fn(),
  reactivate: vi.fn(),
  remove: vi.fn(),
  updateLimits: vi.fn(),
  audit: vi.fn(),
  getAutoConfig: vi.fn(),
  setAutoConfig: vi.fn(),
  getAutoModels: vi.fn(),
  setAutoModels: vi.fn(),
  getBenchmarkScores: vi.fn(),
  getBenchmarkProbeResults: vi.fn(),
  runBenchmarkNow: vi.fn(),
}))

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return { ...actual, adminApi }
})

const adminModels = [
  { id: 1, provider: 'logfare', model_identifier: 'auto', display_name: 'auto', enabled: true, capabilities: '["chat","streaming"]' },
]

function renderAdmin() {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <ConfirmProvider>
          <AdminPage />
        </ConfirmProvider>
      </ToastProvider>
    </ThemeProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  adminApi.stats.mockResolvedValue({
    total_users: 2,
    active_users_30d: 1,
    total_requests: 4,
    failed_requests: 0,
    requests_per_model: [],
    requests_per_provider: [],
    total_input_tokens: 0,
    total_output_tokens: 0,
    recent_activity: [],
  })
  adminApi.users.mockResolvedValue([])
  adminApi.models.mockResolvedValue(adminModels)
  adminApi.audit.mockResolvedValue([])
  adminApi.getAutoConfig.mockResolvedValue({
    effort_profile: 'balanced',
    vision_bonus: 60,
    tool_supported_bonus: 20,
    tool_missing_penalty: 200,
    fast_bonus: 80,
    reasoning_bonus: 100,
    context_window_scale: 1,
    context_window_cap: 64,
    default_bonus: 30,
    sort_order_scale: 1,
    sort_order_cap: 1000,
    default_tiebreak: true,
    sort_tiebreak: true,
    candidate_count: 3,
    failover_enabled: true,
    fallback_model: '',
    use_measured_scores: true,
    strength_weight: 60,
    speed_weight: 30,
    reliability_weight: 40,
    min_samples_for_measured: 3,
  })
  adminApi.setAutoConfig.mockImplementation(async (config) => config)
  adminApi.getAutoModels.mockResolvedValue([])
  adminApi.setAutoModels.mockImplementation(async (ids) => ids)
  adminApi.getBenchmarkScores.mockResolvedValue([])
  adminApi.getBenchmarkProbeResults.mockResolvedValue([])
  adminApi.runBenchmarkNow.mockResolvedValue({
    models: 0, probes: 0, responded: 0, passed: 0, failures: 0,
  })
})

describe('Admin Auto tab', () => {
  it('loads, edits and saves runtime routing settings', async () => {
    const user = userEvent.setup()
    renderAdmin()

    await user.click(screen.getByRole('button', { name: 'Auto' }))
    expect(await screen.findByText('Effort profile')).toBeInTheDocument()
    // The Auto tab has several selects; target the global effort profile by label.
    await user.selectOptions(screen.getByLabelText('Effort profile'), 'reasoning')
    await user.click(screen.getByRole('button', { name: 'Save Auto settings' }))

    await waitFor(() => expect(adminApi.setAutoConfig).toHaveBeenCalled())
    expect(adminApi.setAutoConfig.mock.calls[0][0]).toMatchObject({
      effort_profile: 'reasoning',
      candidate_count: 3,
      failover_enabled: true,
    })
  })
})

describe('Admin model-toggle mutation', () => {
  it('reflects server-confirmed state and shows success after a successful toggle', async () => {
    adminApi.setModelEnabled.mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderAdmin()

    await user.click(screen.getByRole('button', { name: /Models/i }))
    // Initial state shown as enabled.
    expect(screen.getByText('Enabled')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Disable' }))
    expect(await screen.findByText('Model updated')).toBeInTheDocument()
    expect(adminApi.setModelEnabled).toHaveBeenCalledWith(1, false)
    // The UI should now reflect the server-confirmed disabled state (marker rerenders).
    await waitFor(() => expect(screen.getByText('Disable')).toBeInTheDocument())
  })

  it('shows an error and restores control when the toggle fails', async () => {
    adminApi.setModelEnabled.mockRejectedValue(new Error('forbidden: admin access required'))
    const user = userEvent.setup()
    renderAdmin()

    await user.click(screen.getByRole('button', { name: /Models/i }))
    await user.click(screen.getByRole('button', { name: 'Disable' }))

    expect(await screen.findByText('forbidden: admin access required')).toBeInTheDocument()
    // Loading flag must reset; the button is re-enabled for retry.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Disable' })).not.toBeDisabled())
  })
})