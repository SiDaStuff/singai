import { describe, it, expect, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { DEFAULT_CHAT_UI, setChatUi } from '../../lib/chatUi'
import type { TurnSegment } from '../../lib/activity'
import { precedingCommentary } from '../../lib/activityDisplay'
import { TurnProgress } from '../TurnProgress'

const inspect: TurnSegment[] = [
  { kind: 'activity', id: 'a', label: 'Searching files for "app"', status: 'completed', output: 'Found app.ts' },
  { kind: 'activity', id: 'b', label: 'Finding "index"', status: 'completed', output: 'Found index.ts' },
  { kind: 'activity', id: 'c', label: 'Listing project root', status: 'completed', output: 'Root directory' },
]
const thinking: TurnSegment = { kind: 'thinking', id: 't', startedAt: 2000, text: '**Checking paths**\n\nThere are two candidate files.', status: 'active' }
const turn = (segments: TurnSegment[], streaming = true) => <ThemeProvider><TurnProgress segments={segments} streaming={streaming} elapsedMs={14300} rate={24.8} answer="Result"><p>Result</p></TurnProgress></ThemeProvider>

afterEach(() => act(() => setChatUi(DEFAULT_CHAT_UI)))

describe('progressive turn disclosure', () => {
  it('folds related calls at a phase boundary, then summarizes the entire turn', async () => {
    const user = userEvent.setup()
    const { rerender } = render(turn(inspect))
    expect(screen.queryByTestId('work-summary')).toBeNull()
    expect(screen.getByText('project root')).toBeVisible()
    rerender(turn([...inspect, thinking]))
    expect(screen.getByTestId('work-summary')).toHaveTextContent('Ran 2 file searches, listed 1 directory')
    expect(screen.getByTestId('thinking-text')).toHaveTextContent('Checking paths')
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
    const { rerender } = render(turn(inspect.slice(0, 1)))
    await user.click(screen.getByRole('button', { name: /Searching files/ }))
    rerender(turn([...inspect, thinking]))
    expect(screen.getByLabelText('Tool response')).toHaveTextContent('Found app.ts')
    await user.click(screen.getByRole('button', { name: 'Thinking' }))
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
  it('stores only bounded commentary and never duplicates a final answer', () => {
    const history = precedingCommentary([{ kind: 'text', text: 'Checking.' }, ...inspect, { kind: 'text', text: 'Result' }], 'Result')
    expect(history).toEqual([{ before: 'a', text: 'Checking.' }])
    expect(precedingCommentary([{ kind: 'text', text: 'x'.repeat(30000) }, ...inspect], 'Result')?.[0].text).toHaveLength(20000)
  })
})
