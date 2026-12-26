import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '../../lib/theme'
import { DEFAULT_CHAT_UI } from '../../../../workspace/src/lib/chatUi'
import { ActivityTimeline, TurnTimeline } from '../../../../workspace/src/components/ActivityTimeline'
import { EditReviewBar } from '../../../../workspace/src/components/EditReviewBar'
import { workspaceApi, type FileChange } from '../../../../workspace/src/lib/workspaceBridge'
import { beginAgentRun, handleAgentToolRequest, setAgentResultListener } from '../../../../workspace/src/lib/agentTools'
import { setAgentMode } from '../../../../workspace/src/lib/agentMode'

const sampleChange: FileChange = {
  id: 'edit-1',
  run_id: '["u1","c1"]:run-1',
  path: 'src/holdings.ts',
  status: 'pending',
  start_line: 14,
  removed: 2,
  added: 3,
  before: 'const cost = row.price\nreturn cost',
  after: 'const cost = row.cost_basis ?? row.price\nconst valid = cost >= 0\nreturn valid ? cost : 0',
  preview_truncated: false,
}

beforeEach(() => {
  vi.restoreAllMocks()
  setAgentMode('auto')
})

describe('workspace edit review, command response viewer, and thinking defaults', () => {
  it('opens public summaries while active by default', () => {
    expect(DEFAULT_CHAT_UI.autoOpenThinking).toBe(true)
  })

  it('expands a command row when clicked to display the command response', async () => {
    const user = userEvent.setup()
    render(
      <ThemeProvider>
        <TurnTimeline
          segments={[
            {
              kind: 'activity',
              id: 'tool-cmd',
              label: 'Running: npm test',
              output: '$ npm test\nExit code: 0\n\nSTDOUT\nPASS src/holdings.test.ts\n\nSTDERR\n',
              status: 'completed',
              startedAt: 1000,
              endedAt: 1500,
            },
          ]}
        />
      </ThemeProvider>,
    )
    expect(screen.queryByLabelText('Tool response')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Running: npm test/i }))
    expect(screen.getByLabelText('Tool response')).toHaveTextContent('PASS src/holdings.test.ts')
  })

  it('shows read/edit line details and lets the user click an edit to view changes or revert it', async () => {
    const user = userEvent.setup()
    const current: FileChange = { ...sampleChange }
    vi.spyOn(workspaceApi, 'listChanges').mockImplementation(async () => [{ ...current }])
    const reviewSpy = vi.spyOn(workspaceApi, 'reviewEdits').mockImplementation(async (_run, action) => {
      current.status = action === 'keep' ? 'kept' : 'reverted'
    })

    render(
      <ThemeProvider>
        <ActivityTimeline
          groups={[
            {
              label: 'Using browser tools',
              done: true,
              entries: [
                {
                  id: 'tool-read-1',
                  kind: 'local',
                  label: 'Reading src/holdings.ts',
                  detail: 'Lines 1–42 of 42',
                  output: '1: export function getHoldings() {',
                  status: 'completed',
                },
                {
                  id: 'tool-edit-1',
                  kind: 'local',
                  label: 'Editing src/holdings.ts',
                  detail: 'Line 14 · +3 −2',
                  changeId: 'edit-1',
                  status: 'completed',
                },
              ],
            },
          ]}
        />
      </ThemeProvider>,
    )

    expect(screen.getByText('Lines 1–42 of 42')).toBeInTheDocument()
    expect(screen.getByText('Line 14 · +3 −2')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Editing src\/holdings\.ts/i }))
    await waitFor(() => expect(screen.getByLabelText('Changes in src/holdings.ts')).toBeInTheDocument())
    expect(screen.getByText(/14 − const cost = row\.price/)).toBeInTheDocument()
    expect(screen.getByText(/14 \+ const cost = row\.cost_basis/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Revert edit' }))
    expect(reviewSpy).toHaveBeenCalledWith(sampleChange.run_id, 'revert', ['edit-1'])
  })

  it('keeps file diffs and revert controls available inside compacted local-tool work', async () => {
    const user = userEvent.setup()
    const change = { ...sampleChange }
    vi.spyOn(workspaceApi, 'listChanges').mockImplementation(async () => [{ ...change }])
    const reviewSpy = vi.spyOn(workspaceApi, 'reviewEdits').mockImplementation(async (_run, action) => {
      change.status = action === 'keep' ? 'kept' : 'reverted'
    })
    render(<ThemeProvider><ActivityTimeline groups={[{ label: 'Local tools', done: true, entries: [
      { id: 'one', kind: 'local', label: 'Editing src/holdings.ts', changeId: 'edit-1', status: 'completed' },
      { id: 'two', kind: 'local', label: 'Creating src/helper.ts', output: 'Created helper', status: 'completed' },
    ] }]} /></ThemeProvider>)
    expect(screen.getByTestId('work-summary')).toHaveTextContent('Updated 2 files')
    await user.click(screen.getByRole('button', { name: /Updated/ }))
    await user.click(screen.getByRole('button', { name: /Editing src[/]holdings[.]ts/ }))
    await waitFor(() => expect(screen.getByLabelText('Changes in src/holdings.ts')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Revert edit' }))
    expect(reviewSpy).toHaveBeenCalledWith(sampleChange.run_id, 'revert', ['edit-1'])
  })

  it('renders the status bar with total lines changed for the chat run and supports Keep all and Revert all', async () => {
    const user = userEvent.setup()
    const list: FileChange[] = [
      { ...sampleChange },
      {
        ...sampleChange,
        id: 'edit-2',
        path: 'src/portfolio.ts',
        start_line: 8,
        added: 5,
        removed: 1,
      },
    ]
    vi.spyOn(workspaceApi, 'listChanges').mockImplementation(async () => list.map((c) => ({ ...c })))
    const reviewSpy = vi.spyOn(workspaceApi, 'reviewEdits').mockImplementation(async (_run, action) => {
      for (const item of list) item.status = action === 'keep' ? 'kept' : 'reverted'
    })

    render(
      <ThemeProvider>
        <EditReviewBar accountId="u1" conversationId="c1" streaming={false} />
      </ThemeProvider>,
    )

    await waitFor(() => expect(screen.getByRole('region', { name: 'Agent edit review' })).toBeInTheDocument())
    expect(screen.getByText('+8')).toBeInTheDocument()
    expect(screen.getByText('−3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /2 changed files/i })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Keep all' }))
    expect(reviewSpy).toHaveBeenCalledWith(sampleChange.run_id, 'keep')
  })

  it('runs commands with the selected permission mode and preserves failure diagnostics', async () => {
    const run = vi.spyOn(workspaceApi, 'runCommand').mockResolvedValue({
      kind: 'ran', ok: false, exit_code: 1, stdout: 'one test failed', stderr: 'missing package.json', risk: 'safe', required_approval: false,
    })
    const result = await handleAgentToolRequest({
      request_id: 'command-result', tool_id: 'run_command',
      args: { command: 'npm test', timeout_secs: 30, working_dir: 'frontend' },
    })
    expect(run).toHaveBeenCalledWith('auto', 'npm test', false, 30, false, undefined, 'frontend')
    expect(result).not.toHaveProperty('change_tracking')
    expect(result).not.toHaveProperty('command')
    expect(result).toMatchObject({ ok: false, exit_code: 1, stdout: 'one test failed', stderr: 'missing package.json' })
  })

  it('emits tool_call_id and line-change metadata from handleAgentToolRequest', async () => {
    beginAgentRun('u1', 'c1')
    vi.spyOn(workspaceApi, 'editFile').mockResolvedValue({
      ok: true,
      path: '/workspace/src/holdings.ts',
      bytes: 128,
      change: sampleChange,
    })
    const events: Array<{ tool_call_id?: string; tool_id: string; result: Record<string, unknown> }> = []
    setAgentResultListener((ev) => events.push(ev))

    const res = await handleAgentToolRequest({
      request_id: 'req-1',
      tool_call_id: 'call-99',
      tool_id: 'edit_file',
      args: { path: 'src/holdings.ts', search: 'old', replace: 'new' },
    })

    expect(res).toMatchObject({
      ok: true,
      change_id: 'edit-1',
      start_line: 14,
      removed: 2,
      added: 3,
    })
    expect(events).toHaveLength(1)
    expect(events[0].tool_call_id).toBe('call-99')
    setAgentResultListener(null)
  })
})
