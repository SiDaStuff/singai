// WorkspacePanel: the unified tasks+artifacts strip. Verifies it renders
// nothing when empty, shows tabbed Tasks/Artifacts, and that artifact actions
// still wire to the handed-down handlers (Preview/Edit/Download/Delete).
import 'fake-indexeddb/auto'
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { DEFAULT_CHAT_UI, setChatUi } from '../../lib/chatUi'
import { WorkspacePanel } from '../WorkspacePanel'
import type { TaskPlanRecord } from '../../lib/storage/taskPlans'
import type { LocalDocument } from '../../lib/storage/documents'

const PLAN: TaskPlanRecord = {
  id: 'plan-1',
  accountId: 'a',
  conversationId: 'c',
  title: 'Build the landing page',
  objective: 'Ship a polished marketing page',
  version: 1,
  status: 'active',
  createdAt: 0,
  updatedAt: 0,
  tasks: [
    { id: 't1', planId: 'plan-1', accountId: 'a', conversationId: 'c', title: 'Research', dependencies: [], status: 'completed', assignee: 'main_agent', createdAt: 0, updatedAt: 0, result: 'done' },
    { id: 't2', planId: 'plan-1', accountId: 'a', conversationId: 'c', title: 'Design', dependencies: ['t1'], status: 'in_progress', assignee: 'main_agent', createdAt: 0, updatedAt: 0 },
  ],
}

const DOC: LocalDocument = {
  id: 'd1', accountId: 'a', conversationId: 'c',
  name: 'index.html', kind: 'html', content: '<h1>Hi</h1>',
  createdAt: 0, updatedAt: 0,
}

const actions = {
  onPreview: vi.fn(),
  onEdit: vi.fn(),
  onDownload: vi.fn(),
  onDelete: vi.fn(),
  onEditingContent: vi.fn(),
  onSaveEditing: vi.fn(),
  onCancelEditing: vi.fn(),
}

function renderPanel(props?: Partial<Parameters<typeof WorkspacePanel>[0]>) {
  return render(
    <WorkspacePanel
      plan={PLAN}
      artifacts={[DOC]}
      onPreview={actions.onPreview}
      onEdit={actions.onEdit}
      onDownload={actions.onDownload}
      onDelete={actions.onDelete}
      editing={null}
      onEditingContent={actions.onEditingContent}
      onSaveEditing={actions.onSaveEditing}
      onCancelEditing={actions.onCancelEditing}
      {...props}
    />,
  )
}

describe('WorkspacePanel', () => {
  it('renders nothing when there is neither a plan nor artifacts', () => {
    const { container } = render(
      <WorkspacePanel
        artifacts={[]}
        onPreview={actions.onPreview}
        onEdit={actions.onEdit}
        onDownload={actions.onDownload}
        onDelete={actions.onDelete}
        editing={null}
        onEditingContent={actions.onEditingContent}
        onSaveEditing={actions.onSaveEditing}
        onCancelEditing={actions.onCancelEditing}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('shows the task plan under the Tasks tab and wires Cancel', () => {
    const cancel = vi.fn()
    renderPanel({ onCancelPlan: cancel, defaultTab: 'tasks' })
    expect(screen.getByText('Build the landing page')).toBeInTheDocument()
    expect(screen.getByText('Design')).toBeInTheDocument()
    // Plan is live → Cancel is available.
    fireEvent.click(screen.getByText('Cancel plan'))
    expect(cancel).toHaveBeenCalledWith('plan-1')
  })

  it('switches between Tasks and Artifacts tabs', () => {
    renderPanel({ defaultTab: 'tasks' })
    expect(screen.getByText('Design')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Artifacts' }))
    // The artifact row appears (preview/download/delete test-ids present).
    expect(screen.getByTestId('preview-index.html')).toBeInTheDocument()
    expect(screen.getByTestId('delete-index.html')).toBeInTheDocument()
    // Switch back to tasks.
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    expect(screen.getByText('Design')).toBeInTheDocument()
  })

  it('wires artifact action buttons to the handlers', () => {
    renderPanel({ defaultTab: 'artifacts' })
    fireEvent.click(screen.getByTestId('preview-index.html'))
    expect(actions.onPreview).toHaveBeenCalledWith(DOC)
    fireEvent.click(screen.getByLabelText('Edit'))
    expect(actions.onEdit).toHaveBeenCalledWith(DOC)
    fireEvent.click(screen.getByTestId('delete-index.html'))
    expect(actions.onDelete).toHaveBeenCalledWith('index.html')
  })

  it('starts the inline editor with the correct content and saves on Save', () => {
    renderPanel({ defaultTab: 'artifacts', editing: { name: 'index.html', content: '<h1>Hi</h1>' } })
    const ta = screen.getByTestId('doc-editor-textarea') as HTMLTextAreaElement
    expect(ta.value).toContain('Hi')
    fireEvent.change(ta, { target: { value: 'updated' } })
    expect(actions.onEditingContent).toHaveBeenCalledWith('index.html', 'updated')
    fireEvent.click(screen.getByTestId('doc-save'))
    expect(actions.onSaveEditing).toHaveBeenCalled()
  })

  it('without artifacts still shows the task plan (no stray empty artifacts tab)', () => {
    renderPanel({ defaultTab: 'artifacts', artifacts: [] })
    // With a plan but no files, Tasks is the only tab → show the plan.
    expect(screen.getByText('Build the landing page')).toBeInTheDocument()
    expect(screen.queryByText(/No files built/)).not.toBeInTheDocument()
  })
})

it('keeps real progress and the current task visible in Artifacts and when collapsed', () => {
  renderPanel({ defaultTab: 'artifacts' })
  expect(screen.getByTestId('workspace-progress')).toHaveTextContent('1 of 2 complete')
  expect(screen.getByTestId('workspace-progress')).toHaveTextContent('Now: Design')
  fireEvent.click(screen.getByRole('button', { name: /Workspace/ }))
  expect(screen.getByRole('progressbar', { name: 'Task completion' })).toHaveAttribute('aria-valuenow', '1')
  expect(screen.queryByRole('tablist')).toBeNull()
})


it('starts compact in focus view and still lets the user expand the panel', () => {
  setChatUi({ focusMode: true })
  try {
    renderPanel({ defaultTab: 'tasks' })
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.getByRole('progressbar', { name: 'Task completion' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Workspace/ }))
    expect(screen.getByRole('tablist')).toBeInTheDocument()
  } finally { setChatUi(DEFAULT_CHAT_UI) }
})
