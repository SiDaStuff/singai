// ActivityTimeline component: the inline activity narrative. Real work items
// render as plain lines in the conversation flow (Copilot-style) — no box, no
// scroll region, no "N steps · done" summary. Lifecycle plumbing never renders.
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { SubagentDetailModal } from '../SubagentDetailModal'
import { ActivityTimeline, TurnTimeline, WorkingLine } from '../ActivityTimeline'
import type { ActivityGroup, TurnSegment } from '../../lib/activity'

const running: ActivityGroup[] = [
  {
    label: 'Thinking',
    done: false,
    entries: [{ id: 't', kind: 'thinking', label: 'Thinking', status: 'active', startedAt: Date.now() }],
  },
  {
    label: 'Executing tools',
    done: false,
    entries: [
      { id: 'w', kind: 'tool', label: 'Searching the web for "rust"', status: 'active', startedAt: Date.now() },
      { id: 'c1', kind: 'tool', label: 'Calculator', status: 'failed' },
    ],
  },
]

const done: ActivityGroup[] = [
  {
    label: 'Executing tools',
    done: true,
    entries: [{ id: 'w', kind: 'tool', label: 'Searching the web for "rust"', status: 'completed' }],
  },
]

// Request/save plumbing stays hidden; context prep is user-visible and timed.
const withPlumbing: ActivityGroup[] = [
  {
    label: 'Preparing context',
    done: true,
    entries: [{ id: 'c', kind: 'context', label: 'Preparing conversation context', status: 'completed' }],
  },
  {
    label: 'Sending request',
    done: true,
    entries: [{ id: 'r', kind: 'request', label: 'Sending request', status: 'completed' }],
  },
  {
    label: 'Saving response',
    done: true,
    entries: [{ id: 's', kind: 'saving', label: 'Saving your response', status: 'completed' }],
  },
  ...done,
]

function renderTimeline(groups: ActivityGroup[]) {
  return render(
    <ThemeProvider>
      <ActivityTimeline groups={groups} />
    </ThemeProvider>,
  )
}

describe('ActivityTimeline (inline narrative)', () => {
  it('renders nothing when there is no work', () => {
    const { container } = render(
      <ThemeProvider><ActivityTimeline groups={[]} /></ThemeProvider>,
    )
    expect(container.firstChild).toBeNull()
  })

  it('hides context setup from the normal activity view', () => {
    renderTimeline(withPlumbing)
    expect(screen.queryByText(/Preparing conversation context/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Sending request/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Saving/)).not.toBeInTheDocument()
    expect(screen.getByText('Searching the web for "rust"')).toBeInTheDocument()
  })

  it('renders flat inline lines while running (no stage headings, no box)', () => {
    renderTimeline(running)
    expect(screen.getByText('Searching the web for "rust"')).toBeInTheDocument()
    expect(screen.getByText('Calculator')).toBeInTheDocument()
    expect(screen.getAllByText('Thinking').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /Executing tools/ })).not.toBeInTheDocument()
    expect(screen.getAllByTestId('activity-active').length).toBeGreaterThan(0)
  })

  it('keeps the narrative visible when done (no "N steps · done" summary line)', () => {
    renderTimeline(done)
    expect(screen.getByText('Searching the web for "rust"')).toBeInTheDocument()
    expect(screen.queryByText(/steps? · done/)).not.toBeInTheDocument()
    expect(screen.queryByText(/steps? done/)).not.toBeInTheDocument()
    expect(screen.queryByText('Hide steps')).not.toBeInTheDocument()
  })

  it('compacts consecutive edits into an expandable work summary and keeps tool details', async () => {
    const user = userEvent.setup()
    const edits: ActivityGroup[] = [{
      label: 'Executing tools', done: true, entries: [
        { id: 'edit-1', kind: 'tool', label: 'Editing src/a.ts', status: 'completed', startedAt: 1_000, endedAt: 61_000, output: 'Updated the first file' },
        { id: 'edit-2', kind: 'tool', label: 'Creating src/b.ts', status: 'completed', startedAt: 61_000, endedAt: 121_000, output: 'Created the second file' },
      ],
    }]
    renderTimeline(edits)
    expect(screen.getByTestId('work-summary')).toHaveTextContent('Updated 2 files')
    expect(screen.queryByText('src/a.ts')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Updated 2 files/ }))
    await user.click(screen.getByRole('button', { name: /Editing src[/]a[.]ts/ }))
    await user.click(screen.getByRole('button', { name: /Creating src[/]b[.]ts/ }))
    expect(screen.getByText('Updated the first file')).toBeInTheDocument()
    expect(screen.getByText('Created the second file')).toBeInTheDocument()
    expect(screen.getAllByTestId('activity-tool-icon')).toHaveLength(2)
  })

  it('compacts long completed tool lists automatically and shows a timed status without a skeleton while waiting', () => {
    const manyTools: ActivityGroup[] = [{
      label: 'Executing tools', done: true, entries: [
        { id: 'tool-1', kind: 'tool', label: 'Reading section 1', status: 'completed' },
        { id: 'tool-2', kind: 'tool', label: 'Reading section 2', status: 'completed' },
        { id: 'tool-3', kind: 'tool', label: 'Reading section 3', status: 'completed' },
        { id: 'tool-4', kind: 'tool', label: 'Reading section 4', status: 'completed' },
        { id: 'tool-5', kind: 'tool', label: 'Reading section 5', status: 'completed' },
      ],
    }]
    const { unmount } = render(<ThemeProvider><ActivityTimeline groups={manyTools} /></ThemeProvider>)
    expect(screen.getByTestId('work-summary')).toHaveTextContent('Read 5 items')
    unmount()
    render(<ThemeProvider><WorkingLine since={Date.now()} /></ThemeProvider>)
    expect(screen.getByTestId('working-row').querySelector('.skeleton-shimmer')).toBeNull()
    expect(screen.getByTestId('working-elapsed')).toBeInTheDocument()
  })

  it('is a plain inline list — no bordered box and no inner scroll region', () => {
    const { container } = renderTimeline(running)
    const list = container.querySelector('[data-testid="activity-timeline"]')
    expect(list?.tagName).toBe('UL')
    // No element in the timeline scrolls on its own (the chat pane owns scrolling).
    const scrollers = Array.from(container.querySelectorAll('*')).filter((el) =>
      (el.className || '').toString().includes('overflow-y-auto'),
    )
    expect(scrollers).toHaveLength(0)
    // No rounded/bordered container box.
    const boxed = Array.from(container.querySelectorAll('*')).filter((el) => {
      const c = (el.className || '').toString()
      return c.includes('border') || c.includes('rounded-lg')
    })
    expect(boxed).toHaveLength(0)
  })

  it('keeps failed rows visible with their reason', () => {
    const settled: ActivityGroup[] = [
      {
        label: 'Executing tools',
        done: true,
        entries: [
          { id: 'w', kind: 'tool', label: 'Searching the web', status: 'completed' },
          { id: 'c1', kind: 'tool', label: 'Calculator', status: 'failed', detail: 'Monthly credit limit reached for this account' },
        ],
      },
    ]
    renderTimeline(settled)
    expect(screen.getByText('Searching the web')).toBeInTheDocument()
    expect(screen.getByText('Calculator')).toBeInTheDocument()
    expect(screen.getByText('Monthly credit limit reached for this account')).toBeInTheDocument()
  })

  it('labels a started tool call as in progress before its result arrives', () => {
    renderTimeline([{ label: 'Executing tools', done: false, entries: [{ id: 'file-1', kind: 'tool', label: 'Creating src/App.tsx', status: 'active', startedAt: Date.now() }] }])
    expect(screen.getByText('src/App.tsx', { selector: 'code' })).toBeInTheDocument()
    expect(screen.getByTestId('activity-in-progress')).toHaveTextContent('In progress')
  })
})

describe('ActivityTimeline thinking row', () => {
  it('updates an open task inspector and closes with Escape', async () => {
    const user = userEvent.setup()
    let closed = false
    const { rerender } = render(<ThemeProvider><SubagentDetailModal sub={{ callId: 'a', role: 'Audit storage', status: 'running' }} onClose={() => { closed = true }} /></ThemeProvider>)
    const panel = screen.getByRole('dialog', { name: 'Agent task' })
    expect(panel).toBeInTheDocument()
    expect(panel).not.toHaveAttribute('aria-modal')
    expect(panel.parentElement).toHaveClass('pointer-events-none')
    expect(screen.getByRole('status')).toHaveTextContent('Working')
    rerender(<ThemeProvider><SubagentDetailModal sub={{ callId: 'a', role: 'Audit storage', status: 'completed', output: 'Verified result' }} onClose={() => { closed = true }} /></ThemeProvider>)
    expect(screen.getByRole('status')).toHaveTextContent('Completed')
    expect(await screen.findByText('Verified result')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(closed).toBe(true)
  })
  const thinkingGroups: ActivityGroup[] = [
    {
      label: 'Thinking',
      done: false,
      entries: [
        {
          id: 't1',
          kind: 'thinking',
          label: 'Thinking',
          status: 'active',
          startedAt: Date.now() - 3000,
          text: 'I should check the weather before answering.',
        },
      ],
    },
  ]

  it('shows what the model is thinking about instead of a bare "Thinking"', () => {
    renderTimeline(thinkingGroups)
    expect(screen.getByTestId('thinking-row')).toHaveTextContent('Thinking')
    expect(screen.getByTestId('thinking-topic')).toHaveTextContent(
      'I should check the weather before answering',
    )
  })

  it('shows a live elapsed timer', () => {
    renderTimeline(thinkingGroups)
    expect(screen.getByTestId('thinking-elapsed')).toHaveTextContent(/[0-9]+s/)
  })

  it('expands to the streamed reasoning text on click', async () => {
    const user = userEvent.setup()
    renderTimeline(thinkingGroups)
    expect(screen.queryByTestId('thinking-text')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { expanded: false }))
    expect(screen.getByTestId('thinking-text')).toHaveTextContent(
      'I should check the weather before answering.',
    )
  })

  it('freezes the duration once the phase settles', () => {
    const settled: ActivityGroup[] = [
      {
        label: 'Thinking',
        done: true,
        entries: [
          {
            id: 't1',
            kind: 'thinking',
            label: 'Thinking',
            status: 'completed',
            startedAt: 1_000,
            endedAt: 18_000,
            text: 'reasoning',
          },
        ],
      },
    ]
    renderTimeline(settled)
    expect(screen.getByTestId('thinking-elapsed')).toHaveTextContent('17s')
  })
})

describe('TurnTimeline (interleaved transcript)', () => {
  it('keeps separate phases, failures, active work, and worker cards in order', async () => {
    const user = userEvent.setup()
    const steps: TurnSegment[] = [
      { kind: 'activity', id: 'edit-1', label: 'Editing src/a.ts', status: 'completed', startedAt: 1_000, endedAt: 10_000 },
      { kind: 'thinking', id: 'thought', text: 'Check the related module next.', status: 'completed', startedAt: 10_000, endedAt: 12_000 },
      { kind: 'activity', id: 'edit-2', label: 'Editing src/b.ts', status: 'completed', startedAt: 12_000, endedAt: 20_000 },
      { kind: 'activity', id: 'failure', label: 'Running checks', status: 'failed', detail: 'The build reported a missing import.' },
      { kind: 'activity', id: 'worker', label: 'Review changes', status: 'completed', subagentCallId: 'review' },
      { kind: 'activity', id: 'active', label: 'Reading src/c.ts', status: 'active' },
    ]
    render(<ThemeProvider><TurnTimeline segments={steps} streaming /></ThemeProvider>)
    expect(screen.queryByTestId('work-summary')).not.toBeInTheDocument()
    expect(screen.getByTestId('thinking-row')).toBeInTheDocument()
    expect(screen.getByText('The build reported a missing import.')).toBeInTheDocument()
    expect(screen.getByTestId('agent-task-card')).toHaveAttribute('data-status', 'completed')
    expect(screen.getByText('src/c.ts', { selector: 'code' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Check the related module/ }))
    expect(screen.getByTestId('thinking-text')).toHaveTextContent('Check the related module next.')
    await user.click(screen.getByRole('button', { name: 'Thinking' }))
    expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Check the related module next')
  })

  it('compacts consecutive file edits into an expandable work summary', async () => {
    const user = userEvent.setup()
    const edits: TurnSegment[] = [
      { kind: 'activity', id: 'edit-1', label: 'Editing src/a.ts', status: 'completed', startedAt: 1_000, endedAt: 61_000 },
      { kind: 'activity', id: 'edit-2', label: 'Editing src/b.ts', status: 'completed', startedAt: 61_000, endedAt: 121_000 },
    ]
    render(<ThemeProvider><TurnTimeline segments={edits} /></ThemeProvider>)
    expect(screen.getByTestId('work-summary')).toHaveTextContent('Updated 2 files')
    await user.click(screen.getByRole('button', { name: /Updated 2 files/ }))
    expect(screen.getByText('src/a.ts', { selector: 'code' })).toBeInTheDocument()
    expect(screen.getByText('src/b.ts', { selector: 'code' })).toBeInTheDocument()
  })
  it('keeps parallel worker statuses and separates detail navigation from result expansion', async () => {
    const user = userEvent.setup()
    const viewed: string[] = []
    const workers: TurnSegment[] = [
      { kind: 'activity', id: 'agent-a', subagentCallId: 'call-a', label: 'Audit storage', status: 'active', output: 'Storage findings' },
      { kind: 'activity', id: 'agent-b', subagentCallId: 'call-b', label: 'Review Android', status: 'queued' },
    ]
    render(<ThemeProvider><TurnTimeline segments={workers} onViewSubagent={(id) => viewed.push(id)} /></ThemeProvider>)
    const cards = screen.getAllByTestId('agent-task-card')
    expect(cards[0]).toHaveAttribute('data-status', 'active')
    expect(cards[1]).toHaveAttribute('data-status', 'queued')
    await user.click(screen.getByRole('button', { name: /Audit storage/ }))
    expect(viewed).toEqual(['call-a'])
    expect(screen.queryByTestId('agent-task-result')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'View result preview' }))
    expect(screen.getByTestId('agent-task-result')).toHaveTextContent('Storage findings')
    expect(viewed).toEqual(['call-a'])
  })

  it('allows a historical worker result to expand without transient detail state', async () => {
    const user = userEvent.setup()
    render(<ThemeProvider><TurnTimeline segments={[{ kind: 'activity', id: 'agent-history', subagentCallId: 'history', label: 'Review storage', status: 'completed', output: 'Saved findings' }]} /></ThemeProvider>)
    await user.click(screen.getByRole('button', { name: /Review storage/ }))
    expect(screen.getByTestId('agent-task-result')).toHaveTextContent('Saved findings')
  })
  const segments: TurnSegment[] = [
    { kind: 'text', text: 'Let me check that.' },
    {
      kind: 'thinking',
      id: 't1',
      text: 'I need the current weather.',
      status: 'completed',
      startedAt: 1_000,
      endedAt: 4_000,
    },
    {
      kind: 'activity',
      id: 'w1',
      label: 'Searching the web for "weather"',
      status: 'completed',
      startedAt: 4_000,
      endedAt: 5_000,
    },
    { kind: 'text', text: 'It is 47F and clear.' },
  ]

  it('renders text, reasoning, and tools in order', () => {
    const { container } = render(
      <ThemeProvider>
        <TurnTimeline segments={segments} />
      </ThemeProvider>,
    )
    const root = container.querySelector('[data-testid="turn-timeline"]')!
    const text = root.textContent ?? ''
    const iText = text.indexOf('Let me check that.')
    const iThink = text.indexOf('I need the current weather', iText)
    const iTool = text.indexOf('Searching the web')
    const iAnswer = text.indexOf('It is 47F and clear.')
    expect(iText).toBeGreaterThanOrEqual(0)
    expect(iThink).toBeGreaterThan(iText)
    expect(iTool).toBeGreaterThan(iThink)
    expect(iAnswer).toBeGreaterThan(iTool)
  })

  it('renders nothing for an empty turn', () => {
    const { container } = render(
      <ThemeProvider><TurnTimeline segments={[]} /></ThemeProvider>,
    )
    expect(container.firstChild).toBeNull()
  })

  it('shows a live "Working…" row while streaming with no visible activity', () => {
    // Regression: a long silent provider pass used to look frozen — every row was
    // settled and nothing indicated the turn was still running.
    render(
      <ThemeProvider>
        <TurnTimeline segments={segments} streaming lastEventAt={() => Date.now() - 5000} />
      </ThemeProvider>,
    )
    expect(screen.getByTestId('working-row')).toBeInTheDocument()
    expect(screen.getByTestId('working-row')).toHaveTextContent('Thinking')
  })

  it('shows elapsed time without private pauses or phantom ongoing clocks in saved activity', () => {
    const steps: TurnSegment[] = [
      { kind: 'thinking', id: 'pre', text: '', status: 'completed', startedAt: 1000, endedAt: 39000 },
      { kind: 'activity', id: 'create', label: 'Creating index.html', status: 'completed', startedAt: 39000 },
    ]
    render(<ThemeProvider><TurnTimeline segments={steps} /></ThemeProvider>)
    expect(screen.queryByTestId('thinking-row')).toBeNull()
    expect(screen.queryByTestId('activity-elapsed')).toBeNull()
    expect(screen.getByTestId('turn-timing')).toHaveTextContent(/^Elapsed 38s$/)
  })

  it('shows measured setup, thinking, and tool work in the turn overview', () => {
    const timed: TurnSegment[] = [
      { kind: 'activity', id: 'context-prep', label: 'Conversation context ready', detail: 'Task plan and 2 local documents loaded', status: 'completed', startedAt: 1000, endedAt: 2500 },
      { kind: 'thinking', id: 'thinking-1', text: 'hidden', status: 'completed', startedAt: 2500, endedAt: 4500 },
      { kind: 'activity', id: 'tool-1', label: 'Creating src/App.tsx', status: 'completed', startedAt: 4500, endedAt: 7500 },
    ]
    render(<ThemeProvider><TurnTimeline segments={timed} /></ThemeProvider>)
    expect(screen.getByTestId('turn-timing')).toHaveTextContent('Thinking 2s')
    expect(screen.getByTestId('turn-timing')).toHaveTextContent('Working 3s')
    expect(screen.getByTestId('turn-timing')).not.toHaveTextContent('Setup')
    expect(screen.getByText('src/App.tsx', { selector: 'code' })).toBeInTheDocument()
    expect(screen.queryByTestId('context-activity-background')).not.toBeInTheDocument()
  })

  it('does not show "Working…" once the turn has finished', () => {
    render(
      <ThemeProvider>
        <TurnTimeline segments={segments} streaming={false} lastEventAt={() => Date.now() - 5000} />
      </ThemeProvider>,
    )
    expect(screen.queryByTestId('working-row')).toBeNull()
  })

  it('shows "Working…" for a streaming turn with no segments yet', () => {
    render(
      <ThemeProvider>
        <TurnTimeline segments={[]} streaming lastEventAt={() => Date.now()} />
      </ThemeProvider>,
    )
    expect(screen.getByTestId('working-row')).toBeInTheDocument()
  })

  it('renders a "Continuing the work" progress stage', () => {
    const groups: ActivityGroup[] = [
      {
        label: 'Working',
        done: false,
        entries: [
          { id: 'progress', kind: 'progress', label: 'Continuing the work', status: 'active', startedAt: Date.now() },
        ],
      },
    ]
    render(
      <ThemeProvider>
        <ActivityTimeline groups={groups} streaming />
      </ThemeProvider>,
    )
    expect(screen.getByText('Continuing the work')).toBeInTheDocument()
  })

  it('expands a command or tool row on click to view its response', async () => {
    const user = userEvent.setup()
    const segs: TurnSegment[] = [
      {
        kind: 'activity',
        id: 'cmd-1',
        label: 'Running: cargo test',
        detail: 'Exit code 0',
        output: '$ cargo test\nExit code: 0\n\nSTDOUT\ntest result: ok. 12 passed',
        status: 'completed',
        startedAt: 1_000,
        endedAt: 2_000,
      },
    ]
    render(
      <ThemeProvider>
        <TurnTimeline segments={segs} />
      </ThemeProvider>,
    )
    expect(screen.queryByTestId('activity-output')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Running: cargo test/i }))
    expect(screen.getByTestId('activity-output')).toHaveTextContent('test result: ok. 12 passed')
  })

  it('preserves concurrent states and suppresses brief Thinking flashes between tools', () => {
    const multiActive: TurnSegment[] = [
      {
        kind: 'thinking',
        id: 't-first',
        text: 'First thought',
        status: 'active',
        startedAt: 1000,
      },
      {
        kind: 'activity',
        id: 'a-latest',
        label: 'Reading src/App.tsx',
        status: 'active',
        startedAt: 2000,
      },
    ]
    const { unmount } = render(
      <ThemeProvider>
        <TurnTimeline segments={multiActive} streaming lastEventAt={() => Date.now()} />
      </ThemeProvider>,
    )
    // Starting a second activity must not fabricate completion of the first.
    expect(screen.getAllByTestId('activity-active')).toHaveLength(2)
    unmount()

    // A settled tool often hands off to another tool or to the answer
    // immediately. Only show another live status if the gap persists.
    const settledTrailing: TurnSegment[] = [
      {
        kind: 'activity',
        id: 'a-done',
        label: 'Reading src/App.tsx',
        status: 'completed',
        startedAt: 1000,
        endedAt: 1500,
      },
    ]
    const { rerender } = render(
      <ThemeProvider>
        <TurnTimeline segments={settledTrailing} streaming lastEventAt={() => Date.now()} />
      </ThemeProvider>,
    )
    expect(screen.queryByTestId('working-row')).toBeNull()
    expect(screen.queryByTestId('turn-timing')).toBeNull()
    rerender(<ThemeProvider><TurnTimeline segments={settledTrailing} streaming lastEventAt={() => Date.now() - 3000} /></ThemeProvider>)
    expect(screen.getByTestId('working-row')).toBeInTheDocument()
    expect(screen.getAllByTestId('activity-active')).toHaveLength(1)
  })
})


it('shows the latest text without exposing partial Markdown or a block cursor', () => {
  const segments: TurnSegment[] = [{ kind: 'text', text: 'First' }, { kind: 'text', text: '**Latest' }]
  const { container, rerender } = render(<TurnTimeline segments={segments} streaming />)
  expect(container.querySelector('.streaming-cursor')).toBeNull()
  expect(container).toHaveTextContent('Latest')
  expect(container).not.toHaveTextContent('**Latest')
  rerender(<TurnTimeline segments={segments} streaming={false} />)
  expect(container.querySelector('.streaming-cursor')).toBeNull()
})
