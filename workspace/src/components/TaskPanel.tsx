// TaskPanel (Phase 4B): a live view of the current task plan for this
// conversation, driven entirely by the REAL persisted task records in IndexedDB
// (never fabricated). Shows plan title + overall status, real completion %, the
// completed/total count, each task's title/description/status/assignee, the
// current (in_progress) task, and dependency / failure / blocker context.
//
// The plan is passed in as a `TaskPlanRecord` and re-read by the parent whenever
// the local task tools mutate it (see `enableLocalToolBridge`'s
// `onTaskPlanChanged`), so it updates live and restores after refresh.
//
// Performance & scrolling notes (this milestone):
//   * A large plan (100–200+ tasks) must neither lock up page scrolling nor
//     freeze rendering. The task list therefore has its OWN constrained, scrollable
//     region (`max-h-*` + `overflow-y-auto` + `overscroll-contain`), so a long list
//     scrolls inside the panel instead of growing the page / trapping the wheel.
//   * Dependency titles are resolved through a single precomputed `id -> title`
//     map (O(1) per dependency) instead of an O(N) `find` per dependency inside an
//     O(N) list (which was O(N²) for large plans).
//   * Each task row is a memoized component keyed by its fields, so updating one
//     task re-renders only that row, not the whole list.

import { memo, useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  Circle,
  Play,
  PauseCircle,
  AlertTriangle,
  Ban,
  Link2,
  User,
  UserCheck,
  XCircle,
  Trash2,
} from 'lucide-react'
import type { TaskRecord, TaskPlanRecord } from '../lib/storage/taskPlans'
import { planStatusFromTasks } from '../lib/taskEngine'

/** Human label + tone for a task status. */
const TASK_META: Record<TaskRecord['status'], { label: string; chip: string; dot: string }> = {
  queued:      { label: 'Queued',        chip: 'bg-surface-2 text-ink-500',                dot: 'bg-ink-400' },
  ready:       { label: 'Ready',         chip: 'bg-sky-500/15 text-sky-600 dark:text-sky-400', dot: 'bg-sky-500' },
  in_progress: { label: 'In progress',   chip: 'bg-brand-500/15 text-brand-600 dark:text-brand-400', dot: 'bg-brand-500' },
  waiting_user:{ label: 'Waiting on you',chip: 'bg-amber-500/15 text-amber-600 dark:text-amber-400', dot: 'bg-amber-500' },
  blocked:     { label: 'Blocked',       chip: 'bg-red-500/15 text-red-600 dark:text-red-400',  dot: 'bg-red-500' },
  reviewing:   { label: 'Reviewing',     chip: 'bg-violet-500/15 text-violet-600 dark:text-violet-400', dot: 'bg-violet-500' },
  completed:   { label: 'Completed',     chip: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400', dot: 'bg-emerald-500' },
  failed:      { label: 'Failed',        chip: 'bg-red-500/15 text-red-600 dark:text-red-400',  dot: 'bg-red-500' },
  cancelled:   { label: 'Cancelled',     chip: 'bg-surface-2 text-ink-400',                dot: 'bg-ink-300' },
}

const PLAN_META: Record<TaskPlanRecord['status'], string> = {
  draft: 'Draft',
  active: 'Active',
  waiting_user: 'Waiting on you',
  reviewing: 'Reviewing',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

function StatusIcon({ status }: { status: TaskRecord['status'] }) {
  switch (status) {
    case 'completed': return <CheckCircle2 size={14} className="text-emerald-500" />
    case 'in_progress': return <Play size={14} className="text-ink-500" />
    case 'waiting_user': return <PauseCircle size={14} className="text-amber-500" />
    case 'failed':
    case 'blocked': return <AlertTriangle size={14} className="text-red-500" />
    case 'cancelled': return <Ban size={14} className="text-ink-400" />
    case 'ready': return <Circle size={14} className="text-sky-500" />
    default: return <Circle size={14} className="text-ink-300" />
  }
}

/** The task a plan is currently working on (in_progress, preferring dependency-ready). */
function currentTask(plan: TaskPlanRecord): TaskRecord | undefined {
  return plan.tasks.find((t) => t.status === 'in_progress')
    ?? plan.tasks.find((t) => t.status === 'reviewing')
}

/** One task row, memoized on PRIMITIVE fields so a single-task change re-renders
 *  only the affected row, not the whole list. Passing primitives (not the task
 *  object) lets React.memo detect unchanged rows even when the plan object is
 *  replaced. */
const TaskRow = memo(function TaskRow({
  title,
  status,
  description,
  assignee,
  result,
  isCurrent,
  depNames,
}: {
  title: string
  status: TaskRecord['status']
  description?: string
  assignee?: string
  result?: string
  isCurrent: boolean
  /** Comma-joined resolved dependency titles for this task. */
  depNames: string
}) {
  const meta = TASK_META[status]
  return (
    <li className={`rounded-md px-2 py-1.5 ${isCurrent ? 'bg-brand-500/5' : ''}`}>
      <div className="flex items-center gap-2">
        <StatusIcon status={status} />
        <span className={`flex-1 truncate text-[12px] ${status === 'completed' ? 'text-ink-400 line-through' : 'text-ink-800'}`}>
          <span className={status === 'in_progress' ? 'thinking-shimmer-text' : ''}>{title}</span>
        </span>
        <span className="inline-flex items-center gap-1 rounded-full px-1.5 py-px text-[9px] font-medium">
          <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
          {meta.label}
        </span>
      </div>
      {description && (
        <p className="mt-0.5 pl-6 text-[11px] leading-relaxed text-ink-500">{description}</p>
      )}
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-6">
        {depNames && (
          <span className="inline-flex items-center gap-1 text-[10px] text-ink-400">
            <Link2 size={10} /> depends on {depNames}
          </span>
        )}
        <span className="inline-flex items-center gap-1 text-[10px] text-ink-400">
          <User size={10} /> {assignee}
        </span>
        {result && (
          <span className="inline-flex max-w-56 items-center gap-1 truncate text-[10px] text-ink-400">
            {status === 'failed' ? 'reason' : 'note'}: {result}
          </span>
        )}
      </div>
    </li>
  )
})

export function TaskPanel({
  plan,
  onCancelPlan,
  onClearPlan,
  defaultExpanded = false,
  embedded = false,
}: {
  plan?: TaskPlanRecord
  onCancelPlan?: (planId: string) => void
  /** Delete the whole task plan (clears the list entirely). */
  onClearPlan?: (planId: string) => void
  /** Start expanded (true) or collapsed to a compact bar (false). */
  defaultExpanded?: boolean
  /** Render without its own outer card border/bg (when inside a parent shell). */
  embedded?: boolean
}) {
  const [expanded, setExpanded] = useState(defaultExpanded)

  const memos = useMemo(() => {
    if (!plan) return null
    const tasks = plan.tasks
    const completed = tasks.filter((t) => t.status === 'completed').length
    const total = tasks.length
    const pct = total === 0 ? 0 : Math.round((completed / total) * 100)
    const status = planStatusFromTasks(plan)
    const current = total === 0 ? undefined : (currentTask(plan) ?? tasks.find((t) => t.status === 'waiting_user'))
    const blocked = tasks.find((t) => t.status === 'blocked' || t.status === 'failed')
    // O(1) dependency-title resolution (avoids an O(N) find per dependency).
    const titleById = new Map<string, string>()
    for (const t of tasks) titleById.set(t.id, t.title)
    return { tasks, completed, total, pct, status, current, blocked, titleById }
  }, [plan])

  if (!plan || !memos) return null
  const { tasks, total, pct, status, current, blocked, titleById } = memos
  const completed = memos.completed

  return (
    <div className={embedded ? 'my-1' : 'my-2 overflow-hidden rounded-lg border border-brand-500/20 bg-surface-1'}>
      {/* Header */}
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-surface-2"
        aria-expanded={expanded}
      >
        <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-brand-500/15 text-brand-600 dark:text-brand-400">
          <UserCheck size={14} />
        </span>
        <span className="flex-1 truncate text-[13px] font-semibold text-ink-800">{plan.title}</span>
        <span
          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
            status === 'completed' ? 'bg-emerald-500/15 text-emerald-600' :
            status === 'failed' ? 'bg-red-500/15 text-red-600' :
            status === 'waiting_user' ? 'bg-amber-500/15 text-amber-600' :
            status === 'cancelled' ? 'bg-surface-2 text-ink-400' :
            'bg-brand-500/15 text-brand-600'
          }`}
        >
          {PLAN_META[status] ?? status}
        </span>
        <span className="text-[11px] tabular-nums text-ink-500">
          {pct}%
        </span>
        {expanded ? <ChevronDown size={14} className="text-ink-400" /> : <ChevronRight size={14} className="text-ink-400" />}
      </button>

      {expanded && (
        <div className="border-t border-surface-2 px-3 py-2">
          {/* Progress bar from REAL records */}
          <div className="mb-2">
            <div className="flex items-center justify-between text-[11px] text-ink-500">
              <span>{completed} of {total} tasks complete</span>
              {current && <span className="truncate pl-3 text-ink-400">Now: {current.title}</span>}
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
              <div
                className={`h-full rounded-full transition-all ${status === 'failed' ? 'bg-red-500' : 'bg-brand-500'}`}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>

          {plan.objective && (
            <p className="mb-2 text-[12px] leading-relaxed text-ink-600">{plan.objective}</p>
          )}

          {blocked && (
            <div className="mb-2 flex items-start gap-1.5 rounded-md bg-red-500/10 px-2 py-1.5 text-[11px] text-red-600 dark:text-red-400">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>
                {blocked.status === 'failed' ? 'A task failed' : 'A task is blocked'}: “{blocked.title}”
                {blocked.result ? ` — ${blocked.result}` : ''}
              </span>
            </div>
          )}

          {/* Task list: constrained to its own scroll region so a large plan scrolls
              INSIDE the panel and never grows the page or traps the wheel. */}
          <ul className="max-h-64 space-y-1 overflow-y-auto overscroll-contain pr-1">
            {tasks.map((t) => {
              const depNames = t.dependencies.map((id) => titleById.get(id)).filter(Boolean).join(', ')
              return (
                <TaskRow
                  key={t.id}
                  title={t.title}
                  status={t.status}
                  description={t.description}
                  assignee={t.assignee}
                  result={t.result}
                  isCurrent={current?.id === t.id}
                  depNames={depNames}
                />
              )
            })}
          </ul>

          {/* Cancel + Clear actions */}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {onCancelPlan && status !== 'completed' && status !== 'cancelled' && (
              <button
                type="button"
                onClick={() => onCancelPlan(plan.id)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-400"
                title="Stop remaining work and cancel this plan (completed tasks are kept)"
              >
                <XCircle size={12} /> Cancel plan
              </button>
            )}
            {onClearPlan && (
              <button
                type="button"
                onClick={() => onClearPlan(plan.id)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-ink-500 transition-colors hover:bg-surface-2 hover:text-red-600"
                title="Delete this task list entirely"
              >
                <Trash2 size={12} /> Clear list
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}