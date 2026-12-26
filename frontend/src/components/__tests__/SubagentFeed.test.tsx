import { afterEach, describe, expect, it } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { setChatUi } from '../../lib/chatUi'
import { setChatUi as setDesktopChatUi } from '../../../../workspace/src/lib/chatUi'
import { appendSubagentFeed, subagentFeedSegments, type SubagentFeedEvent } from '../../lib/subagentFeed'
import { SubagentDetailModal } from '../SubagentDetailModal'
import { TurnTimeline } from '../ActivityTimeline'
import { subagentFeedSegments as desktopSegments } from '../../../../workspace/src/lib/subagentFeed'
import { SubagentDetailModal as DesktopModal } from '../../../../workspace/src/components/SubagentDetailModal'
import { TurnTimeline as DesktopTimeline } from '../../../../workspace/src/components/ActivityTimeline'

const feed: SubagentFeedEvent[] = [
  { type: 'delta', text: 'Checking the source.', at: 1000 },
  { type: 'thinking', text: 'I should read the file first.', at: 2000 },
  { type: 'tool', tool: { id: 'read', name: 'read_project_file', status: 'start', arguments: '{"path":"src/main.rs"}' }, at: 3000 },
  { type: 'tool', tool: { id: 'read', name: 'read_project_file', status: 'success', result: 'File contents' }, at: 4000 },
  { type: 'thinking', text: 'Now verify the result.', at: 5000 },
  { type: 'delta', text: 'The source is correct.', at: 6000 },
]

afterEach(() => act(() => {
  setChatUi({ autoOpenThinking: false })
  setDesktopChatUi({ autoOpenThinking: false })
}))

for (const [surface, convert, Modal, Timeline, setPreferences] of [
  ['web', subagentFeedSegments, SubagentDetailModal, TurnTimeline, setChatUi],
  ['desktop', desktopSegments, DesktopModal, DesktopTimeline, setDesktopChatUi],
] as const) {
  describe(`${surface} Live activity shares the main feed`, () => {
    it('renders identical markup and interactions with interleaved text, thinking and tool results', async () => {
      const sub = { callId: 'assignment', role: 'Check source', status: 'completed', feed }
      const segments = convert(sub)
      expect(segments.map((s) => s.kind)).toEqual(['text', 'thinking', 'activity', 'thinking', 'text'])
      expect(segments[2]).toMatchObject({ label: 'Reading src/main.rs', status: 'completed', startedAt: 3000, endedAt: 4000 })
      const user = userEvent.setup()
      render(<ThemeProvider><div data-testid="main-feed"><Timeline segments={segments} /></div><Modal sub={sub} onClose={() => {}} /></ThemeProvider>)
      const main = within(screen.getByTestId('main-feed')).getByTestId('turn-timeline')
      const dialog = within(screen.getByRole('dialog'))
      const live = dialog.getByTestId('turn-timeline')
      expect(live.innerHTML).toBe(main.innerHTML)
      expect(dialog.getAllByTestId('thinking-row')).toHaveLength(2)
      expect(dialog.getByTestId('turn-timeline').querySelectorAll('li.activity-step')).toHaveLength(3)
      await user.click(dialog.getByRole('button', { name: /Reading src\/main.rs/ }))
      expect(dialog.getByLabelText('Tool response')).toHaveTextContent('File contents')
      expect(dialog.queryByTestId('working-row')).not.toBeInTheDocument()
    })

    it('updates one live tool row in place and respects thinking preferences', () => {
      setPreferences({ autoOpenThinking: true })
      const sub = { callId: 'assignment', role: 'Check source', status: 'running', feed: feed.slice(0, 3) }
      const { rerender } = render(<ThemeProvider><Modal sub={sub} onClose={() => {}} /></ThemeProvider>)
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('I should read the file first')
      expect(screen.queryByTestId('thinking-text')).toBeNull()
      // Before the result arrives, web renders this non-inspectable row as text.
      expect(screen.getAllByText('src/main.rs', { selector: 'code' })).toHaveLength(1)
      expect(screen.getAllByTestId('activity-active')).toHaveLength(1)
      rerender(<ThemeProvider><Modal sub={{ ...sub, status: 'completed', feed }} onClose={() => {}} /></ThemeProvider>)
      expect(screen.getAllByRole('button', { name: /Reading src\/main.rs/ })).toHaveLength(1)
      expect(screen.queryByTestId('activity-active')).not.toBeInTheDocument()
    })

    it('switches the collapsed topic and auto-open preview to the latest Responses summary', () => {
      const first = '**Preparing frontend review**'
      const second = '**Capturing command output**'
      const sub = { callId: 'thinking', role: 'Check source', status: 'running', thinking: first }
      const { rerender } = render(<ThemeProvider><Modal sub={sub} onClose={() => {}} /></ThemeProvider>)
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Preparing frontend review')
      rerender(<ThemeProvider><Modal sub={{ ...sub, thinking: `${first}\n\n${second}` }} onClose={() => {}} /></ThemeProvider>)
      expect(screen.getByTestId('thinking-topic')).toHaveTextContent('Capturing command output')
      act(() => setPreferences({ autoOpenThinking: true }))
      expect(screen.getByTestId('thinking-text')).toHaveTextContent('Capturing command output')
      expect(screen.getByTestId('thinking-text')).not.toHaveTextContent('Preparing frontend review')
    })

    it('uses the shared Working row for an assignment with no events yet', () => {
      render(<ThemeProvider><Modal sub={{ callId: 'queued', role: 'Check source', status: 'queued' }} onClose={() => {}} /></ThemeProvider>)
      expect(screen.getByText('Live activity')).toBeInTheDocument()
      expect(screen.getByTestId('working-row')).toBeInTheDocument()
    })

    it('updates the same nested row from preview through execution and discards abandoned previews', () => {
      const sub = { call_id: 'agent', role: 'Writer', status: 'running' }
      const draft = { name: 'create_file', id: 'draft-sub-1-2', status: 'preparing', arguments: '{"path":"notes.md"}' }
      let feed = appendSubagentFeed([], { ...sub, tool_call: draft }, 100)
      for (let lines = 1; lines <= 250; lines++) {
        feed = appendSubagentFeed(feed, { ...sub, tool_call: { ...draft, lines } }, 100 + lines)
      }
      expect(feed).toHaveLength(1)
      expect(convert({ ...sub, feed })[0]).toMatchObject({ startedAt: 100, label: 'Creating notes.md', detail: '250 lines', status: 'active' })
      expect(appendSubagentFeed(feed, { ...sub, tool_call: { ...draft, status: 'cancelled' } }, 500)).toEqual([])
      const tool = { id: 'write', name: draft.name, draft_id: draft.id, status: 'start' }
      feed = appendSubagentFeed(feed, { ...sub, tool_call: tool }, 600)
      feed = appendSubagentFeed(feed, { ...sub, tool_call: { ...tool, status: 'success', result: 'Saved' } }, 2600)
      expect(convert({ ...sub, feed })).toEqual([expect.objectContaining({ id: 'write', status: 'completed', startedAt: 100, endedAt: 2600, label: 'Creating notes.md', detail: '250 lines' })])
    })

    it('keeps failure states, malformed arguments and older timestamp-free feeds safe', () => {
      const segments = convert({ status: 'failed', feed: [
        { type: 'thinking', text: 'Checking.' },
        { type: 'tool', tool: { id: 'bad', name: 'read_project_file', status: 'start', arguments: '{bad' } },
        { type: 'tool', tool: { id: 'bad', name: 'read_project_file', status: 'error', result: 'Missing path' } },
        { type: 'tool', tool: { id: 'bad', name: 'read_project_file', status: 'start' } },
      ] })
      expect(segments[1]).toMatchObject({ status: 'failed', output: 'Missing path' })
      render(<ThemeProvider><Timeline segments={segments} /></ThemeProvider>)
      expect(screen.queryByTestId('thinking-elapsed')).not.toBeInTheDocument()
      expect(screen.queryByTestId('activity-active')).not.toBeInTheDocument()
    })

    it('adapts legacy thinking/content fallback without inventing tool success', () => {
      expect(convert({ status: 'completed', thinking: 'Check it.', content: 'Done.' }).map((s) => s.kind)).toEqual(['thinking', 'text'])
      expect(convert({ status: 'completed', feed: [{ type: 'tool', tool: { id: 'pending', name: 'calculator', status: 'start' } }] })[0]).toMatchObject({ status: 'cancelled' })
    })
  })
}
