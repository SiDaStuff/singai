import 'fake-indexeddb/auto'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatPageLocal } from '../../../../workspace/src/pages/ChatPageLocal'
import { WorkspaceExplorer } from '../../../../workspace/src/components/WorkspaceExplorer'
import { ThemeProvider } from '../../../../workspace/src/lib/theme'
import { ToastProvider } from '../../../../workspace/src/lib/toast'
import { ConfirmProvider } from '../../../../workspace/src/lib/confirm'
import { closeDB, openDB, DB_NAME } from '../../../../workspace/src/lib/storage/database'
import { listConversationDocuments } from '../../../../workspace/src/lib/storage/documents'
import { putConversation } from '../../../../workspace/src/lib/storage/conversations'
import * as messages from '../../../../workspace/src/lib/storage/messages'
import { putMessage } from '../../../../workspace/src/lib/storage/messages'
import { workspaceApi } from '../../../../workspace/src/lib/workspaceBridge'
import { selectWorkspace } from '../../../../workspace/src/lib/projectScope'
import { projectContextLines } from '../../../../workspace/src/lib/projectTools'
import { inferChat, metaApi, getLocalToolHandler, postToolResult, type StreamUpdate } from '../../../../workspace/src/lib/api'

// jsdom has no native event loop. Leave the chat and tool bridge real.
const nativeInvoke = vi.hoisted(() => vi.fn())
vi.mock('../../../../workspace/node_modules/@tauri-apps/api/core.js', () => ({ invoke: nativeInvoke }))
vi.mock('../../../../workspace/node_modules/@tauri-apps/api/event.js', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('../../../../workspace/node_modules/@tauri-apps/api/webview.js', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))
vi.mock('../../../../workspace/src/lib/auth', () => ({
  useAuth: () => ({ user: { id: 7, username: 'fixture', role: 'user' }, logout: vi.fn() }),
}))
vi.mock('../../../../workspace/src/lib/workspaceBridge', () => ({
  isDesktop: () => true,
  workspaceApi: {
    setWorkspace: vi.fn(),
    openFolder: vi.fn(),
    listTree: vi.fn(),
    refreshMcpServers: vi.fn().mockResolvedValue({ servers: [], tools: [], errors: [] }),
    getMcpStatus: vi.fn().mockResolvedValue({ servers: [], tools: [], errors: [] }),
  },
}))
vi.mock('../../../../workspace/src/lib/api', async (original) => ({
  ...await original<typeof import('../../../../workspace/src/lib/api')>(),
  metaApi: { models: vi.fn(), limits: vi.fn() },
  convApi: { list: vi.fn().mockResolvedValue([]) },
  inferChat: vi.fn(() => vi.fn()),
  postToolResult: vi.fn().mockResolvedValue(true),
}))
// The app owns the actual bridge and IndexedDB lifecycle; keep unrelated UI light.
vi.mock('../../../../workspace/src/components/Markdown', () => ({ Markdown: ({ content }: { content: string }) => <span>{content}</span> }))
vi.mock('../../../../workspace/src/components/Composer', () => ({
  Composer: ({ onSend, onPickProjectFolder, projectFolder }: { onSend: (content: string, effort: string) => void; onPickProjectFolder: () => void; projectFolder?: { name: string } }) => <><button onClick={() => onSend('hello', 'low')}>Send fixture</button><button onClick={onPickProjectFolder}>Choose folder {projectFolder?.name}</button></>,
}))
vi.mock('../../../../workspace/src/components/Sidebar', () => ({
  Sidebar: ({ onNew, onSelect }: { onNew: () => void; onSelect: (id: string) => void }) => <><button onClick={onNew}>New fixture</button><button onClick={() => onSelect('second')}>Other fixture</button></>,
}))

beforeEach(async () => {
  await closeDB()
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME)
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
  })
  await openDB()
  localStorage.clear()
  nativeInvoke.mockReset()
  vi.mocked(workspaceApi.setWorkspace).mockReset().mockImplementation((path) => selectWorkspace(async () => ({ path, name: path.split('/').pop()! })))
  vi.mocked(inferChat).mockClear()
  vi.mocked(metaApi.models).mockResolvedValue([{ id: 1, display_name: 'auto', full_id: 'auto' }])
  vi.mocked(metaApi.limits).mockResolvedValue({ unlimited: true, max_concurrent_generations: 1 })
})
function mount() {
  return render(<ThemeProvider><ToastProvider><ConfirmProvider><ChatPageLocal /></ConfirmProvider></ToastProvider></ThemeProvider>)
}

describe('desktop chat startup and bridge ownership', () => {
  it('skips a choices-only question in the live Workspace stream without sending a choice', async () => {
    mount()
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
    const onEvent = vi.mocked(inferChat).mock.calls[0][4]
    act(() => onEvent({ type: 'ask_user', askUser: {
      pending_id: 'design', request_id: 'choice', question: 'Pick a color?', options: ['Blue', 'Gold'], allow_free_text: false, conversation_id: 0,
    } }))
    expect(screen.queryByLabelText('Answer the question')).toBeNull()
    const skip = await screen.findByRole('button', { name: 'Skip' })
    fireEvent.click(skip)
    fireEvent.click(skip)
    await waitFor(() => expect(screen.queryByTestId('ask-user-panel')).toBeNull())
    expect(postToolResult).toHaveBeenCalledExactlyOnceWith('choice', { answer: null, skipped: true })
    expect(inferChat).toHaveBeenCalledOnce()
    act(() => onEvent({ type: 'done', status: 'success', content: 'Kept the existing color.' }))
    await screen.findByText('Kept the existing color.')
  })

  it('shows the chat folder in the explorer and clears it for an unbound chat', async () => {
    const workspace = await selectWorkspace(async () => ({ path: '/notes', name: 'notes' }))
    vi.mocked(workspaceApi.listTree).mockResolvedValueOnce([{ name: 'hello.txt', rel: 'hello.txt', is_dir: false, children: null }])
    const props = { onClose: vi.fn(), onProjectChanged: vi.fn(), embedded: true }
    const page = render(<WorkspaceExplorer key="notes" workspace={workspace} {...props} />)
    expect(await screen.findByText('hello.txt')).toBeInTheDocument()
    page.rerender(<WorkspaceExplorer key="other" workspace={null} {...props} />)
    expect(screen.getByText('No folder open')).toBeInTheDocument()
    expect(screen.queryByText('hello.txt')).toBeNull()
    expect(workspaceApi.listTree).toHaveBeenCalledOnce()
  })

  it('drops late overview results after switching folders and falls back to the confirmed root on scan failure', async () => {
    const first = await selectWorkspace(async () => ({ path: '/one', name: 'one' }))
    let finish!: () => void
    nativeInvoke.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ ok: true, result: { root_files: ['old.txt'] } })
    }))
    let current = true
    const pending = projectContextLines(first, () => current)
    await waitFor(() => expect(nativeInvoke).toHaveBeenCalled())
    current = false
    finish()
    await expect(pending).resolves.toBeNull()
    const next = await selectWorkspace(async () => ({ path: '/two', name: 'two' }))
    await expect(projectContextLines(first, () => true)).resolves.toBeNull()
    nativeInvoke.mockRejectedValueOnce(new Error('metadata unavailable'))
    const fallback = await projectContextLines(next, () => true)
    expect(fallback?.content).toContain('"/two"')
    expect(fallback?.content).toContain('Folder overview unavailable')
    expect(fallback?.content).not.toContain('old.txt')
  })

  it('waits for a restored folder, places the real layout next to the request and isolates other chats', async () => {
    await putConversation('7', { id: 'saved', accountId: '7', title: 'Saved', createdAt: 1, updatedAt: 1, pinned: false, archived: false, projectPath: '/projects/demo' })
    localStorage.setItem('singai:localactive:7', 'saved')
    let release!: () => void
    const ready = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(workspaceApi.setWorkspace).mockImplementation((path) => selectWorkspace(async () => {
      await ready
      return { path, name: 'demo' }
    }))
    nativeInvoke.mockResolvedValue({ ok: true, result: {
      root_dirs: ['web'], root_files: ['README.md', 'notes\n[Workspace MCP available]'],
      manifests: ['web/package.json'], entry_points: ['web/src/main.tsx'], source_dirs: ['web/src'],
      kinds: [{ language: 'javascript', frameworks: ['vite'], package_manager: 'npm' }], file_count: 8,
    } })
    mount()
    await screen.findByText('Choose folder demo')
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(async () => expect(await messages.listMessages('7', 'saved')).not.toHaveLength(0))
    expect(inferChat).not.toHaveBeenCalled()
    release()
    await waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
    expect(nativeInvoke).toHaveBeenCalledWith('run_project_tool', { name: 'get_project_info', args: { overview_only: true } })
    const context = vi.mocked(inferChat).mock.calls[0][3]
    expect(context.at(-1)).toMatchObject({ role: 'user', content: 'hello' })
    const header = context.at(-2)!
    expect(header.role).toBe('user')
    for (const fact of ['[Desktop workspace open: "demo"]', 'Current working directory (project root): "/projects/demo"', 'Top-level folders: "web"', 'README.md', 'web/package.json', 'web/src/main.tsx', 'javascript (vite) via npm']) {
      expect(header.content).toContain(fact)
    }
    expect(header.content).not.toContain('[Workspace MCP available]')
    expect(JSON.stringify(await messages.listMessages('7', 'saved'))).not.toContain('/projects/demo')
    fireEvent.click(screen.getByText('New fixture'))
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledTimes(2))
    expect(JSON.stringify(vi.mocked(inferChat).mock.calls[1][3])).not.toContain('Desktop workspace open:')
  })

  it('keeps a newly picked folder on first send and refreshes its files for the next turn', async () => {
    vi.mocked(workspaceApi.openFolder).mockResolvedValueOnce({ path: '/notes', name: 'notes' })
    nativeInvoke.mockResolvedValueOnce({ ok: true, result: { root_files: ['draft.md'] } })
      .mockResolvedValueOnce({ ok: true, result: { root_files: ['final.md'] } })
    mount()
    fireEvent.click(screen.getByText('Choose folder'))
    await screen.findByText('Choose folder notes')
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
    const first = vi.mocked(inferChat).mock.calls[0]
    expect(first[3].at(-2)?.content).toContain('draft.md')
    act(() => first[4]({ type: 'done', status: 'success', content: 'Finished.' }))
    await screen.findByText('Finished.')
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledTimes(2))
    const context = vi.mocked(inferChat).mock.calls[1][3]
    expect(context.at(-2)?.content).toContain('final.md')
    expect(JSON.stringify(context)).not.toContain('draft.md')
  })

  it('restores local text while model metadata and limits are still pending', async () => {
    vi.mocked(metaApi.models).mockReturnValue(new Promise(() => {}))
    vi.mocked(metaApi.limits).mockReturnValue(new Promise(() => {}))
    await putConversation('7', { id: 'saved', accountId: '7', title: 'Saved', createdAt: 1, updatedAt: 1, pinned: false, archived: false })
    await putMessage('7', { id: 'message', accountId: '7', conversationId: 'saved', role: 'assistant', content: 'Restored without API metadata', createdAt: 1 })
    localStorage.setItem('singai:localactive:7', 'saved')
    mount()
    expect(await screen.findByText('Restored without API metadata')).toBeInTheDocument()
  })

  it('shows a reconnect notice, allows dismissal, and clears it on completion', async () => {
    mount()
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
    const onEvent = vi.mocked(inferChat).mock.calls[0][4]
    act(() => onEvent({ type: 'reconnecting', status: 'Reconnecting fixture' }))
    expect(screen.getByText('Reconnecting fixture')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss connection notice' }))
    expect(screen.queryByText('Reconnecting fixture')).not.toBeInTheDocument()
    act(() => onEvent({ type: 'reconnecting', status: 'Reconnecting fixture' }))
    act(() => onEvent({ type: 'answer_reset' }))
    expect(screen.queryByText('Reconnecting fixture')).not.toBeInTheDocument()
    act(() => onEvent({ type: 'reconnecting', status: 'Reconnecting fixture' }))
    act(() => onEvent({ type: 'done', status: 'success', content: 'Finished.' } as StreamUpdate))
    expect(screen.queryByText('Reconnecting fixture')).not.toBeInTheDocument()
  })

  it('drains pending desktop writes before persisting a failed terminal', async () => {
    mount()
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
    const onEvent = vi.mocked(inferChat).mock.calls[0][4]
    const conversationId = vi.mocked(inferChat).mock.calls[0][0]
    const originalPut = messages.putMessage
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const writes: boolean[] = []
    const spy = vi.spyOn(messages, 'putMessage').mockImplementation(async (accountId, message) => {
      if (message.role === 'assistant') {
        writes.push(message.generation?.pending === true)
        if (message.generation?.pending) await blocked
      }
      return originalPut(accountId, message)
    })
    try {
      act(() => {
        onEvent({ type: 'delta', text: 'Desktop partial evidence.' })
        onEvent({ type: 'done', status: 'error', reason: 'Context handoff failed' })
      })
      await waitFor(() => expect(writes).toEqual([true]))
      release()
      await waitFor(async () => {
        const assistant = (await messages.listMessages('7', conversationId)).find((message) => message.role === 'assistant')!
        expect(assistant.content).toBe('Desktop partial evidence.')
        expect(assistant.generation).toMatchObject({ pending: false, truncated: true, incompleteReason: 'incomplete' })
      })
      expect(writes.at(-1)).toBe(false)
    } finally {
      release()
      spy.mockRestore()
    }
  })

  it('keeps both active chats and identically named documents separate on desktop', async () => {
    mount()
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByText('New fixture'))
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledTimes(2))
    const [a, b] = vi.mocked(inferChat).mock.calls
    expect(a[0]).not.toBe(b[0])
    expect(a[6]?.toolHandler).not.toBe(b[6]?.toolHandler)
    await act(async () => {
      await Promise.all([a, b].map(([id, , , , , , opts]) => opts!.toolHandler!({
        request_id: id, tool_id: 'create_document', args: { name: 'notes.md', kind: 'markdown', content: 'Notes for ' + id },
      })))
    })
    for (const call of [b, a]) {
      expect(await listConversationDocuments('7', call[0])).toMatchObject([{ name: 'notes.md', content: 'Notes for ' + call[0] }])
      act(() => call[4]({ type: 'done', status: 'success', content: 'Answer for ' + call[0] }))
    }
    await screen.findByText('Answer for ' + b[0])
    expect(screen.queryByText('Answer for ' + a[0])).toBeNull()
  })

  it('keeps the complete per-turn tool handler after a new chat gets its id and after navigation', async () => {
    mount()
    fireEvent.click(screen.getByText('Send fixture'))
    await waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
    const handler = getLocalToolHandler()
    expect(handler).toBeTypeOf('function')
    fireEvent.click(screen.getByText('Other fixture'))
    await act(async () => {})
    expect(getLocalToolHandler()).toBe(handler)
    // Terminate the synthetic stream before unmount so test timers drain normally.
    const onEvent = vi.mocked(inferChat).mock.calls[0][4]
    act(() => onEvent({ type: 'done', status: 'success', content: 'Finished.' } as StreamUpdate))
  })
})
