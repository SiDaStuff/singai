import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { DEFAULT_CHAT_UI, setChatUi } from '../../lib/chatUi'
import type { ActivityGroup, TurnSegment } from '../../lib/activity'
import { precedingCommentary } from '../../lib/activityDisplay'
import { TurnProgress } from '../TurnProgress'
import { TurnProgress as DesktopProgress } from '../../../../workspace/src/components/TurnProgress'

const inspect: TurnSegment[] = [
  { kind: 'activity', id: 'a', label: 'Searching files for "app"', status: 'completed', output: 'Found app.ts' },
  { kind: 'activity', id: 'b', label: 'Finding "index"', status: 'completed', output: 'Found index.ts' },
  { kind: 'activity', id: 'c', label: 'Listing project root', status: 'completed', output: 'Root directory' },
]
const thinking: TurnSegment = { kind: 'thinking', id: 't', startedAt: 2000, text: '**Checking paths**\n\nThere are two candidate files.', status: 'active' }
const turn = (segments: TurnSegment[], streaming = true) => <ThemeProvider><TurnProgress segments={segments} streaming={streaming} elapsedMs={14300} rate={24.8} answer="Result"><p>Result</p></TurnProgress></ThemeProvider>

afterEach(() => act(() => setChatUi(DEFAULT_CHAT_UI)))

for (const [surface, Progress] of [['web', TurnProgress], ['workspace', DesktopProgress]] as const) {
  describe(`${surface} tool timing`, () => {
    it('keeps one live line from startup through split headings, tools and new checkpoints', () => {
      const view = (segments: TurnSegment[]) => <ThemeProvider><Progress streaming segments={segments} /></ThemeProvider>
      const { rerender } = render(view([]))
      expect(screen.getByTestId('turn-footer')).toHaveTextContent(/^Thinking$/)
      rerender(view([{ ...thinking, text: '**' }]))
      expect(screen.getByTestId('turn-footer')).toHaveTextContent(/^Thinking$/)
      rerender(view([{ ...thinking, text: '**Preparing offline DDA raycasting**' }]))
      expect(screen.queryByTestId('thinking-context')).toBeNull()
      const row = screen.getByTestId('thinking-topic')
      expect(row).toHaveTextContent('Preparing offline DDA raycasting')
      rerender(view([{ ...thinking, text: '**Preparing offline DDA raycasting**\n\nBuilding a playable block sandbox' }]))
      expect(screen.getByTestId('thinking-topic')).toBe(row)
      expect(row).toHaveTextContent('Building a playable block sandbox')
      expect(screen.queryByTestId('thinking-text')).toBeNull()
      rerender(view([{ ...thinking, status: 'completed', text: '**Preparing offline DDA raycasting**\n\nBuilding a playable block sandbox' }]))
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Building a playable block sandbox')
      const tool: TurnSegment = { kind: 'activity', label: 'Creating block-grove.html', id: 'draft-1', status: 'active' }
      rerender(view([tool]))
      expect(screen.queryByTestId('turn-footer')).toBeNull()
      rerender(view([{ ...tool, status: 'completed' }, { ...thinking, text: '', startedAt: Date.now() }]))
      expect(screen.queryByText(/Last step/)).toBeNull()
      rerender(view([{ ...tool, status: 'completed' }, { ...thinking, text: 'Checking controls' }]))
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Checking controls')
      expect(screen.queryByTestId('turn-footer')).toBeNull()
    })

    it('samples growing lines without postponing updates or flashing a partial new step', () => {
      vi.useFakeTimers()
      try {
        const view = (text: string) => <ThemeProvider><Progress streaming segments={[{ ...thinking, text }]} /></ThemeProvider>
        const { rerender } = render(view('Creating game design'))
        const row = screen.getByTestId('thinking-row')
        expect(row).toHaveTextContent('Thinking · Creating game design')
        rerender(view('Creating game design do'))
        act(() => vi.advanceTimersByTime(750))
        rerender(view('Creating game design document'))
        expect(row).not.toHaveTextContent('document')
        act(() => vi.advanceTimersByTime(250))
        expect(row).toHaveTextContent('Thinking · Creating game design document')
        rerender(view('Creating game design document\n**Tes'))
        expect(row).toHaveTextContent('Creating game design document')
        rerender(view('Creating game design document\n**Testing the controls**'))
        expect(row).toHaveTextContent('Thinking · Testing the controls')
        expect(screen.getByText(/Thinking ·/)).toBeVisible()
        expect(screen.getByText(/Thinking ·/)).not.toHaveClass('sr-only')
      } finally { vi.useRealTimers() }
    })

    it('updates one compact public topic in place and keeps the full summary available on demand', async () => {
      const user = userEvent.setup()
      const view = (text: string) => <ThemeProvider><Progress streaming segments={[{ ...thinking, text }]} /></ThemeProvider>
      const { rerender } = render(view(''))
      expect(screen.queryByTestId('thinking-row')).toBeNull()
      expect(screen.getByTestId('turn-footer')).toHaveTextContent('Thinking')
      const first = 'Checking the page layout'
      rerender(view(first))
      const topic = screen.getByTestId('thinking-topic')
      expect(topic).toHaveTextContent(first)
      expect(topic).toHaveClass('truncate')
      expect(screen.getByRole('button', { name: /Thinking/, expanded: false })).toBeVisible()
      expect(screen.queryByTestId('turn-footer')).toBeNull()
      expect(screen.queryByTestId('thinking-text')).toBeNull()
      rerender(view(first + '\n\nComparing the breakpoints'))
      expect(screen.getByTestId('thinking-topic')).toBe(topic)
      expect(topic).toHaveTextContent('Comparing the breakpoints')
      expect(topic).not.toHaveTextContent(first)
      await user.click(topic)
      rerender(view(first + '\n\nComparing the breakpoints\n\nTesting narrow widths'))
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Testing narrow widths')
      expect(screen.getByTestId('thinking-text')).toHaveTextContent(first)
      expect(screen.getByTestId('thinking-text')).toHaveTextContent('Comparing the breakpoints')
      await user.click(screen.getByRole('button', { expanded: true }))
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Testing narrow widths')
    })

    it('labels an active task as context until a public topic arrives', () => {
      const view = (text: string) => <ThemeProvider><Progress streaming currentTask="Check navigation" segments={[{ ...thinking, text }]} /></ThemeProvider>
      const { rerender } = render(view(''))
      expect(screen.getByTestId('thinking-task')).toHaveTextContent('Check navigation')
      rerender(view('Checking anchor targets'))
      expect(screen.queryByTestId('thinking-task')).toBeNull()
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Checking anchor targets')
    })

    it('shows one timed turn for a buffered 354-line call, including saved traces without an elapsed field', () => {
      const groups: ActivityGroup[] = [{ label: 'Work', done: true, entries: [
        { id: 'pre', kind: 'thinking', label: 'Thinking', status: 'completed', startedAt: 1000, endedAt: 39000 },
        { id: 'file', kind: 'tool', label: 'Creating index.html', detail: '354 lines', status: 'completed', startedAt: 39000, endedAt: 39065 },
        { id: 'post', kind: 'thinking', label: 'Thinking', text: '  \n', status: 'completed', startedAt: 39065, endedAt: 39500 },
      ] }]
      const { container } = render(<ThemeProvider><Progress groups={groups} detailed streaming={false} /></ThemeProvider>)
      expect(screen.getByTestId('turn-summary')).toHaveTextContent('Completed 1 step in 38s')
      expect(container.querySelectorAll('li.activity-step')).toHaveLength(1)
      expect(screen.getByTestId('turn-timeline')).toHaveTextContent(/Creating index\.html.*354 lines/)
      expect(container).not.toHaveTextContent(/Thinking|<1s/)
    })

    it('updates the live draft in place, keeps its real timing, and waits through short tool handoffs', () => {
      vi.useFakeTimers()
      try {
        const start = Date.now()
        const before: TurnSegment = { ...thinking, text: '', startedAt: start - 1000, endedAt: start, status: 'completed' }
        const file: TurnSegment = { kind: 'activity', id: 'draft-0', label: 'Creating index.html', status: 'active', startedAt: start }
        const view = (segments: TurnSegment[], at: number) => <ThemeProvider><Progress streaming segments={segments} startedAt={start - 1000} lastEventAt={() => at} /></ThemeProvider>
        const { rerender } = render(view([before, { ...file, detail: '8 lines' }], start))
        const draft = screen.getByTestId('tool-progress')
        expect(draft).toHaveTextContent('8 lines')
        expect(screen.queryByText('Thinking')).toBeNull()
        act(() => vi.advanceTimersByTime(3900))
        rerender(view([before, { ...file, detail: '9 lines' }], Date.now()))
        expect(screen.getByTestId('tool-progress')).toBe(draft)
        expect(draft).toHaveTextContent('9 lines')
        const after = Date.now()
        const done: TurnSegment = { ...file, id: 'file', status: 'completed', endedAt: after, detail: '354 lines' }
        rerender(view([before, done], after))
        expect(screen.queryByText('Thinking')).toBeNull()
        rerender(view([before, done, { ...thinking, startedAt: after, text: '' }], after))
        expect(screen.getByTestId('activity-elapsed')).toHaveTextContent('3s')
        expect(screen.queryByText('Thinking')).toBeNull()
        act(() => vi.advanceTimersByTime(2500))
        expect(screen.getByTestId('turn-footer')).toHaveTextContent('Thinking')
        expect(screen.queryByTestId('thinking-row')).toBeNull()
      } finally { vi.useRealTimers() }
    })
  })
}

describe('progressive turn disclosure', () => {
  it('keeps narration and groups adjacent tools across empty pauses, preserving terminal error states', () => {
    const pause: TurnSegment = { ...thinking, text: '', status: 'completed' }
    const segments: TurnSegment[] = [{ kind: 'text', text: 'Checking.' }, pause, inspect[0], { ...pause, id: 'other' }, inspect[1]]
    expect(precedingCommentary(segments, 'Result')).toEqual([{ before: 'a', text: 'Checking.' }])
    const { rerender } = render(turn(segments, false))
    expect(screen.getByTestId('turn-summary')).toHaveTextContent('Completed 2 steps in 14s')
    rerender(<ThemeProvider><TurnProgress detailed streaming={false} segments={segments} /></ThemeProvider>)
    expect(screen.getByTestId('work-summary')).toHaveTextContent('Ran 2 file searches')
    rerender(turn([pause], false))
    expect(screen.queryByTestId('turn-summary')).toBeNull()
    rerender(turn([{ ...pause, status: 'failed' }], false))
    expect(screen.getByTestId('turn-summary')).toHaveTextContent('1 failed')
    rerender(turn([{ ...pause, status: 'cancelled' }], false))
    expect(screen.getByTestId('turn-summary')).toHaveTextContent('Stopped after 1 step')
  })
  it('folds related calls at a phase boundary, then summarizes the entire turn', async () => {
    const user = userEvent.setup()
    const { rerender } = render(turn(inspect))
    expect(screen.queryByTestId('work-summary')).toBeNull()
    expect(screen.getByText('project root')).toBeVisible()
    rerender(turn([...inspect, thinking]))
    expect(screen.getByTestId('work-summary')).toHaveTextContent('Ran 2 file searches, listed 1 directory')
    expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Checking paths')
    expect(screen.queryByTestId('thinking-text')).toBeNull()
    const terminal = [...inspect, { ...thinking, status: 'completed' as const, endedAt: 4000 }, { kind: 'text' as const, text: 'Result' }]
    rerender(turn(terminal, false))
    expect(screen.queryByTestId('turn-footer')).toBeNull()
    expect(screen.queryByTestId('turn-timeline')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Completed 4 steps in 14s' }))
    expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Checking paths')
    expect(screen.getAllByText('Result')).toHaveLength(1)
    await user.click(screen.getByTestId('work-summary').querySelector('button')!)
    await user.click(screen.getByRole('button', { name: /Listing project root/ }))
    expect(screen.getByLabelText('Tool response')).toHaveTextContent('Root directory')
  })
  it('respects opened tool details and explicit thinking choices across regrouping and completion', async () => {
    const user = userEvent.setup()
    act(() => setChatUi({ autoOpenThinking: true }))
    const { rerender } = render(turn(inspect.slice(0, 1)))
    await user.click(screen.getByRole('button', { name: /Searching files/ }))
    rerender(turn([...inspect, thinking]))
    expect(screen.getByLabelText('Tool response')).toHaveTextContent('Found app.ts')
    await user.click(screen.getByRole('button', { name: /Checking paths/, expanded: true }))
    expect(screen.queryByTestId('thinking-text')).toBeNull()
    await user.click(screen.getByRole('button', { name: /Checking paths/ }))
    rerender(turn([...inspect, { ...thinking, status: 'completed' }], false))
    expect(screen.getByTestId('thinking-text')).toHaveTextContent('two candidate files')
    expect(screen.getByTestId('turn-summary')).toHaveAttribute('aria-expanded', 'true')
    await user.click(screen.getByTestId('turn-summary'))
    expect(screen.queryByTestId('turn-timeline')).toBeNull()
  })
  it('keeps a failure visible in the summary and a cancelled turn distinct from a successful one', async () => {
    const user = userEvent.setup()
    const { rerender } = render(turn([...inspect, { kind: 'activity', id: 'bad', label: 'Reading a.ts', status: 'failed', detail: 'Access denied' }], false))
    expect(screen.getByTestId('turn-summary')).toHaveTextContent('1 failed')
    await user.click(screen.getByTestId('turn-summary'))
    expect(screen.getByText('Access denied')).toBeVisible()
    rerender(turn([{ ...thinking, status: 'cancelled' }], false))
    expect(screen.getByTestId('turn-summary')).toHaveTextContent('Stopped after 1 step')
  })
  it('keeps speed opt-in and public progress free of placeholder bars and busy indicators', () => {
    const { container } = render(turn([{ ...thinking, text: '' }]))
    expect(screen.getAllByText('Thinking')).toHaveLength(1)
    expect(screen.queryByText(/tok\/s/)).toBeNull()
    expect(container.querySelector('.skeleton-shimmer, .turn-dot, .animate-spin, .activity-ring-spin')).toBeNull()
    act(() => setChatUi({ showGenerationSpeed: true }))
    expect(screen.getByText('25 tok/s')).toBeVisible()
  })
  it('retains a readable status with animation off and keeps setup separate from continuation text', () => {
    act(() => setChatUi({ showTypingIndicator: false }))
    const { rerender } = render(turn([{ ...thinking, text: '' }]))
    expect(screen.getByText('Thinking')).toBeVisible()
    expect(screen.getByText('Thinking')).not.toHaveClass('thinking-shimmer-text')
    rerender(<ThemeProvider><TurnProgress streaming detailed segments={[
      { kind: 'activity', id: 'context-prep', label: 'Preparing conversation context', status: 'completed' },
      { kind: 'text', text: 'Earlier' }, { kind: 'text', text: ' continued.' },
    ]}><p>Earlier continued.</p></TurnProgress></ThemeProvider>)
    expect(screen.getAllByText('Earlier continued.')).toHaveLength(1)
  })
  it('shows no filler beneath streaming prose and returns to Thinking only during a pause', () => {
    const renderText = (at: number) => <ThemeProvider><TurnProgress streaming segments={[{ kind: 'text', text: 'Here it is.' }]}
      lastEventAt={() => at} answer="Here it is."><p>Here it is.</p></TurnProgress></ThemeProvider>
    const { rerender } = render(renderText(Date.now()))
    expect(screen.queryByTestId('turn-footer')).toBeNull()
    rerender(renderText(Date.now() - 3000))
    expect(screen.getByTestId('turn-footer')).toHaveTextContent('Thinking')
    rerender(turn([{ kind: 'activity', id: 'draft-0', label: 'Creating notes.md', status: 'active' }]))
    expect(screen.getByTestId('tool-progress')).toHaveTextContent('Creating notes.md')
    expect(screen.queryByTestId('turn-footer')).toBeNull()
  })
  it('keeps earlier prose visible exactly once across a hidden reasoning boundary', () => {
    render(turn([
      { kind: 'text', text: 'Earlier prose.' },
      { ...thinking, status: 'completed', text: '' },
      { kind: 'text', text: 'Result' },
    ]))
    expect(screen.getAllByText('Earlier prose.')).toHaveLength(1)
    expect(screen.getAllByText('Result')).toHaveLength(1)
    expect(screen.queryByTestId('thinking-row')).toBeNull()
  })
  it('stores only bounded commentary and never duplicates a final answer', () => {
    const history = precedingCommentary([{ kind: 'text', text: 'Checking.' }, ...inspect, { kind: 'text', text: 'Result' }], 'Result')
    expect(history).toEqual([{ before: 'a', text: 'Checking.' }])
    expect(precedingCommentary([{ kind: 'text', text: 'x'.repeat(30000) }, ...inspect], 'Result')?.[0].text).toHaveLength(20000)
  })
})
