// AdminAuto live benchmark UX: the "Run benchmark now" button streams live
// per-model probe progress and, on completion, renders the ranked result (which
// model Auto picks + per-model scores). Drives the real component wiring.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoTab } from '../AdminAuto'

const { adminApi, toastSuccess, toastError } = vi.hoisted(() => ({
  adminApi: {
    getAutoConfig: vi.fn(),
    setAutoConfig: vi.fn(),
    models: vi.fn(),
    getAutoModels: vi.fn(),
    setAutoModels: vi.fn(),
    getBenchmarkScores: vi.fn(),
    runBenchmarkNow: vi.fn(),
    streamBenchmarkNow: vi.fn(),
  },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('../../lib/api', () => ({ adminApi }))
vi.mock('../../lib/mutation', () => ({
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}))
vi.mock('../../lib/toast', () => ({ useToast: () => ({ success: toastSuccess, error: toastError }) }))

const CONFIG = {
  effort_profile: 'auto',
  vision_bonus: 40, tool_supported_bonus: 20, tool_missing_penalty: 30,
  fast_bonus: 20, reasoning_bonus: 25, context_window_scale: 2,
  context_window_cap: 60, default_bonus: 10, sort_order_scale: 1,
  sort_order_cap: 20, default_tiebreak: true, sort_tiebreak: true,
  candidate_count: 3, failover_enabled: true, fallback_model: 'a/b',
  vision_capable_bonus: 0, long_context_bonus: 0, long_context_threshold: 0,
  max_candidates: 0, recent_model_bonus: 0, soft_sort_penalty: 0,
  context_tiebreak: true, order_tiebreak: true, require_configured_provider: true,
  allow_text_fallback_for_images: true, prefer_recent_model: false,
  enforce_context_limits: false, context_reserve_output: 0,
  use_measured_scores: true, min_samples_for_measured: 1,
  strength_weight: 30, speed_weight: 20, reliability_weight: 20,
  effort_profiles: { low: null, medium: null, high: null, ultra: null },
}

const MODELS = [
  { id: 1, display_name: 'Logfare Auto', provider: 'logfare', model_identifier: 'auto', enabled: true },
  { id: 2, display_name: 'Mistral MoE', provider: 'logfare', model_identifier: 'mistral', enabled: true },
]

beforeEach(() => {
  vi.clearAllMocks()
  adminApi.getAutoConfig.mockResolvedValue(CONFIG)
  adminApi.models.mockResolvedValue(MODELS)
  adminApi.getAutoModels.mockResolvedValue([])
  adminApi.getBenchmarkScores.mockResolvedValue([])
})

describe('AutoTab — live benchmark', () => {
  it('shows live per-model progress and a ranked result with the Auto pick', async () => {
    // Capture the handlers the component registers with streamBenchmarkNow.
    let handlers: Record<string, any> = {}
    const cancel = vi.fn()
    adminApi.streamBenchmarkNow.mockImplementation((h: Record<string, any>) => {
      handlers = h
      return cancel
    })

    render(<AutoTab />)
    await screen.findByText('Measured benchmark scores')
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark now' }))

    expect(adminApi.streamBenchmarkNow).toHaveBeenCalled()
    // The button disables while probing.
    expect(screen.getByRole('button', { name: 'Running probes…' })).toBeDisabled()

    // start: two models being measured.
    act(() => handlers.onStart([{ model_id: 1, provider: 'logfare', identifier: 'auto' }]))

    // probe: one pass, one miss for model 1.
    act(() => handlers.onProbe({ model_ref: 'logfare/auto', probe_id: 'arithmetic_1', responded: true, passed: true }))
    act(() => handlers.onProbe({ model_ref: 'logfare/auto', probe_id: 'json_1', responded: true, passed: false }))
    // Model answered both probes, passed 1, got 1 wrong → live progress line.
    expect(screen.getByText('✓ 1 passed · ✗ 1 wrong · — 0 no reply')).toBeInTheDocument()

    // Auto chooses model 2 even though model 1 tops the reliability list.
    act(() =>
      handlers.onComplete({
        summary: { models: 1, probes: 2, responded: 2, passed: 1, failures: 0 },
        auto_pick_id: 2,
        ranking: [
          { model_id: 1, speed: 80, reliability: 100, samples: 2, avg_latency_ms: 1200, avg_tokens_per_sec: null },
          { model_id: 2, speed: 60, reliability: 91, samples: 7, avg_latency_ms: 1350, avg_tokens_per_sec: null },
        ],
      }),
    )

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Benchmark complete'))
    expect(screen.getByText('Auto pick').parentElement).toHaveTextContent('Mistral MoE')
    expect(screen.getByText('180/200 · 2 samples')).toBeInTheDocument()
    expect(screen.getAllByText('Logfare Auto').length).toBeGreaterThan(0)
    expect(screen.getByText('1 models · 2 probes · 1 passed · 0 failed')).toBeInTheDocument()
  })

  it('reports an error surfaced by the stream', async () => {
    let handlers: Record<string, any> = {}
    adminApi.streamBenchmarkNow.mockImplementation((h: Record<string, any>) => {
      handlers = h
      return vi.fn()
    })
    render(<AutoTab />)
    await screen.findByText('Measured benchmark scores')
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark now' }))
    act(() => handlers.onError(new Error('provider unreachable')))
    // The error is surfaced in the component (via `setError`), not a toast.
    expect(await screen.findByText('provider unreachable')).toBeInTheDocument()
  })
})