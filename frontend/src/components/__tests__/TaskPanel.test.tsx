// TaskPanel (Phase 4B): renders REAL persisted task-plan data — title, overall
// status, actual completion %, completed/total counts, task titles/descriptions/
// statuses, the current (in_progress) task, dependencies, assignee, expand/
// collapse, and the cancel action. Never fabricated.
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ThemeProvider } from '../../lib/theme'
import { TaskPanel } from '../TaskPanel'
import type { TaskPlanRecord } from '../../lib/storage/taskPlans'

function makePlan(): TaskPlanRecord {
  const now = Date.now()
  return {
    id: 'plan1',
    accountId: '7',
    conversationId: 'conv1',
    title: 'Build the landing page',
    objective: 'Ship an accessible, responsive landing page.',
    status: 'active',
    version: 4,
    createdAt: now,
    updatedAt: now,
    tasks: [
      {
        id: 't1', planId: 'plan1', accountId: '7', conversationId: 'conv1',
        title: 'Research', description: 'Gather competitor examples',
        dependencies: [], status: 'completed', assignee: 'main_agent',
        createdAt: now, updatedAt: now, result: 'Looked at 3 sites',
      },
      {
        id: 't2', planId: 'plan1', accountId: '7', conversationId: 'conv1',
        title: 'Design', description: 'Wireframe the hero section',
        dependencies: ['t1'], status: 'in_progress', assignee: 'main_agent',
        createdAt: now, updatedAt: now,
      },
      {
        id: 't3', planId: 'plan1', accountId: '7', conversationId: 'conv1',
        title: 'Build', dependencies: ['t2'], status: 'queued', assignee: 'main_agent',
        createdAt: now, updatedAt: now,
      },
    ],
  }
}

function renderPanel(plan?: TaskPlanRecord, onCancel?: (id: string) => void, defaultExpanded = true) {
  return render(
    <ThemeProvider>
      <TaskPanel plan={plan} onCancelPlan={onCancel} defaultExpanded={defaultExpanded} />
    </ThemeProvider>,
  )
}

describe('TaskPanel', () => {
  it('shows the plan title, derived status, real completion %, and counts', () => {
    renderPanel(makePlan())
    expect(screen.getByText('Build the landing page')).toBeInTheDocument()
    expect(screen.getByText('Active')).toBeInTheDocument()
    // 1 of 3 tasks complete → 33%.
    expect(screen.getByText('1 of 3 tasks complete')).toBeInTheDocument()
    expect(screen.getByText('33%')).toBeInTheDocument()
  })

  it('lists every task with its real status, description, current task, dependency, and assignee', () => {
    renderPanel(makePlan())
    expect(screen.getByText('Research')).toBeInTheDocument()
    expect(screen.getByText('Design')).toBeInTheDocument()
    expect(screen.getByText('Build')).toBeInTheDocument()
    expect(screen.getByText('Wireframe the hero section')).toBeInTheDocument()
    // Current (in_progress) task is surfaced.
    expect(screen.getByText(/Now: Design/)).toBeInTheDocument()
    // Dependency annotation references the real dependency title.
    expect(screen.getByText(/depends on Research/)).toBeInTheDocument()
    // Assignee is always main agent.
    expect(screen.getAllByText('main_agent').length).toBeGreaterThan(0)
    // Completed task shows its real completion note.
    expect(screen.getByText(/Looked at 3 sites/)).toBeInTheDocument()
  })

  it('collapses and re-expands', async () => {
    const user = userEvent.setup()
    renderPanel(makePlan())
    expect(screen.getByText('Research')).toBeInTheDocument()
    // Collapse hides the task list.
    await user.click(screen.getByRole('button', { name: /Build the landing page/ }))
    expect(screen.queryByText('Research')).toBeNull()
    // Re-expand restores it.
    await user.click(screen.getByRole('button', { name: /Build the landing page/ }))
    expect(screen.getByText('Research')).toBeInTheDocument()
  })

  it('starts COMPACT (collapsed) by default, showing only the summary bar', () => {
    // defaultExpanded=false → the task list + cancel action are hidden; the
    // compact header (title + status + %) is still visible.
    renderPanel(makePlan(), vi.fn(), false)
    expect(screen.getByText('Build the landing page')).toBeInTheDocument()
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.queryByText('Research')).toBeNull()
    expect(screen.queryByRole('button', { name: /Cancel plan/ })).toBeNull()
  })

  it('renders nothing when there is no plan', () => {
    const { container } = renderPanel(undefined)
    expect(container.firstChild).toBeNull()
  })

  it('offers cancel only for a cancellable (live) plan and invokes it', async () => {
    const onCancel = vi.fn()
    const user = userEvent.setup()
    renderPanel(makePlan(), onCancel)
    const btn = screen.getByRole('button', { name: /Cancel plan/ })
    await user.click(btn)
    expect(onCancel).toHaveBeenCalledWith('plan1')
  })

  it('does NOT offer cancel for a completed or cancelled plan', () => {
    // All tasks completed → derived status = completed → not cancellable.
    const allDone = makePlan()
    allDone.tasks = allDone.tasks.map((t) => ({ ...t, status: 'completed' as typeof t.status }))
    renderPanel(allDone, vi.fn())
    expect(screen.queryByRole('button', { name: /Cancel plan/ })).toBeNull()
  })

  it('gives the task list its own constrained scroll region (not the page)', () => {
    renderPanel(makePlan())
    // The rendered <ul> must be a self-scrolling region so a long list cannot
    // grow the page or trap the wheel/touch.
    const list = document.querySelector('ul')
    expect(list).not.toBeNull()
    expect(list!.className).toContain('overflow-y-auto')
    expect(list!.className).toContain('overscroll-contain')
    expect(list!.className).toContain('max-h-')
  })

  it('renders a large plan (200 tasks) as a self-scrolling list without flattening the page', () => {
    const plan = makePlan()
    const now = Date.now()
    plan.tasks = Array.from({ length: 200 }, (_, i) => ({
      id: `big-${i}`,
      planId: 'plan1',
      accountId: '7',
      conversationId: 'conv1',
      title: `Task ${i}`,
      description: i % 2 === 0 ? `Description for task ${i}` : undefined,
      dependencies: i > 0 ? [`big-${i - 1}`] : [],
      status: i < 7 ? ('in_progress' as const) : i % 4 === 0 ? ('completed' as const) : ('queued' as const),
      assignee: 'main_agent',
      createdAt: now,
      updatedAt: now,
    }))
    renderPanel(plan)
    // The list container is the bounded scroll region (not the page body).
    const list = document.querySelector('ul')!
    expect(list.className).toContain('max-h-')
    expect(list.className).toContain('overflow-y-auto')
    // A sample of the many tasks renders.
    expect(screen.getByText('Task 0')).toBeInTheDocument()
    expect(screen.getByText('Task 199')).toBeInTheDocument()
  })

  it('expands and collapses the task list within a large plan without error', async () => {
    const user = userEvent.setup()
    const plan = makePlan()
    const now = Date.now()
    plan.tasks = Array.from({ length: 120 }, (_, i) => ({
      id: `x-${i}`,
      planId: 'plan1',
      accountId: '7',
      conversationId: 'conv1',
      title: `X ${i}`,
      dependencies: [],
      status: 'queued' as const,
      assignee: 'main_agent',
      createdAt: now,
      updatedAt: now,
    }))
    renderPanel(plan)
    expect(screen.getAllByText(/X /).length).toBeGreaterThan(0)
    // Collapse hides the list.
    await user.click(screen.getByRole('button', { name: /Build the landing page/ }))
    expect(screen.queryByText('X 0')).toBeNull()
    // Re-expand restores it.
    await user.click(screen.getByRole('button', { name: /Build the landing page/ }))
    expect(screen.getByText('X 0')).toBeInTheDocument()
  })
})