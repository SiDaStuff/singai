// WorkspacePanel: a single, unified strip above the composer that collects the
// chat's persistent work-in-progress — the live task plan and the files
// (artifacts) the agent built — into ONE clean, tabbed container.
//
// Before this, the chat stacked several small bordered cards (TaskPanel,
// Artifacts list, banners) independently above the composer, which read as
// busy and unpolished. This panel gives them a shared visual language: a quiet
// header with a summary, a tab switcher when both kinds exist, a consistent
// surface, and hover-revealed actions for artifacts.
//
// It renders NOTHING when there is neither a task plan nor any artifact, so an
// ordinary conversation stays clean.
import { useEffect, useMemo, useState } from 'react'
import { useChatUi } from '../lib/chatUi'
import {
  ChevronDown,
  Clapperboard,
  Eye,
  FileCode2,
  FileJson,
  FileText,
  FolderOpen,
  ListChecks,
  Pencil,
  ExternalLink,
  X,
  Trash2,
  Download,
} from 'lucide-react'
import type { TaskPlanRecord } from '../lib/storage/taskPlans'
import type { LocalDocument } from '../lib/storage/documents'
import { TaskPanel } from './TaskPanel'
import { kindLabel, methodForKind } from '../lib/fileKinds'

export type WorkspaceTab = 'tasks' | 'artifacts'

interface WorkspacePanelProps {
  /** Start collapsed when there is already an inline website card. */
  compact?: boolean
  /** The live task plan for this conversation, if one exists. */
  plan?: TaskPlanRecord
  onCancelPlan?: (planId: string) => void
  /** Delete the whole task list. */
  onClearPlan?: (planId: string) => void
  /** The artifacts (files) the agent produced in this conversation. */
  artifacts: LocalDocument[]
  /** Open an artifact in the (sandboxed) preview popup. */
  onPreview: (doc: LocalDocument) => void
  /** Start an inline edit of an artifact's full contents. */
  onEdit: (doc: LocalDocument) => void
  /** Download an artifact to the local machine. */
  onDownload: (doc: LocalDocument) => void
  onDelete: (name: string) => void
  /** Live inline-editing state, when the user is editing one artifact. */
  editing?: { name: string; content: string } | null
  onEditingContent: (name: string, content: string) => void
  onSaveEditing: () => void
  onCancelEditing: () => void
  /** Which tab to start on (defaults to the tab that has content). */
  defaultTab?: WorkspaceTab
}

/** A per-kind file icon so artifacts read as files, not a grey blob. */
function FileIcon({ kind }: { kind: string }) {
  const k = kind.toLowerCase()
  const props = { size: 16, className: 'shrink-0' }
  if (k === 'json') return <FileJson {...props} className="shrink-0 text-amber-500" />
  if (k === 'html' || k === 'css' || k === 'js' || k === 'ts' || k === 'jsx' || k === 'tsx') {
    return <FileCode2 {...props} className="shrink-0 text-sky-500" />
  }
  if (k === 'md' || k === 'markdown' || k === 'txt') return <FileText {...props} className="shrink-0 text-ink-400" />
  return <FileText {...props} className="shrink-0 text-ink-400" />
}

export function WorkspacePanel({
  plan,
  onCancelPlan,
  onClearPlan,
  artifacts,
  onPreview,
  onEdit,
  onDownload,
  onDelete,
  editing,
  onEditingContent,
  onSaveEditing,
  onCancelEditing,
  defaultTab,
  compact = false,
}: WorkspacePanelProps) {
  const hasTasks = Boolean(plan)
  const hasArtifacts = artifacts.length > 0
  // Render nothing when there's nothing to show — keep an ordinary chat clean.
  const visible = hasTasks || hasArtifacts
  const ui = useChatUi()
  const preference = `${ui.focusMode}:${ui.compactWorkspace}:${compact}`
  const allTasksComplete = Boolean(plan && plan.tasks.length > 0 && plan.tasks.every((task) => task.status === 'completed'))
  const defaultExpanded = !compact && !ui.focusMode && !ui.compactWorkspace && !allTasksComplete && (typeof window === 'undefined' || window.innerWidth >= 640)
  const [expansion, setExpansion] = useState({ preference, open: defaultExpanded })
  const expanded = !!editing || (expansion.preference === preference ? expansion.open : defaultExpanded)
  const [tab, setTab] = useState<WorkspaceTab>(
    defaultTab ?? (hasTasks ? 'tasks' : 'artifacts'),
  )
  const [docked, setDocked] = useState(false)
  useEffect(() => {
    const undock = () => setDocked(false)
    window.addEventListener('sing:undock-workspace-panel', undock)
    return () => window.removeEventListener('sing:undock-workspace-panel', undock)
  }, [])

  const summary = useMemo(() => {
    const parts: string[] = []
    if (hasTasks && plan) {
      const done = plan.tasks.filter((t) => t.status === 'completed').length
      parts.push(done === plan.tasks.length ? `${done}/${plan.tasks.length} complete` : `${done}/${plan.tasks.length} tasks`)
    }
    if (hasArtifacts) parts.push(`${artifacts.length} file${artifacts.length === 1 ? '' : 's'}`)
    return parts.join(' · ')
  }, [hasTasks, plan, hasArtifacts, artifacts.length])

  const completed = plan?.tasks.filter((task) => task.status === 'completed').length ?? 0
  const current = plan?.tasks.find((task) => task.status === 'in_progress')
    ?? plan?.tasks.find((task) => task.status === 'reviewing')
    ?? plan?.tasks.find((task) => task.status === 'waiting_user')

  if (!visible) return null

  // If only one kind exists, we don't show tabs — just that view.
  const showTabs = hasTasks && hasArtifacts
  const activeTab: WorkspaceTab = editing ? 'artifacts' : showTabs ? tab : (hasTasks ? 'tasks' : 'artifacts')
  const showTasks = activeTab === 'tasks'
  const showArtifacts = activeTab === 'artifacts'

  return (
    <section
      className={`shrink-0 rounded-xl border border-surface-2 bg-surface-0/95 shadow-sm backdrop-blur-sm ${docked ? 'fixed right-2 top-2 bottom-2 z-40 overflow-auto rounded-xl border shadow-2xl' : 'mx-3 mb-2'}`}
      aria-label="Workspace"
      data-testid="workspace-panel"
      style={docked ? { resize: 'horizontal', minWidth: '18rem', maxWidth: 'min(80vw, 52rem)', width: 'min(28rem, 80vw)' } : undefined}
    >
      <div className={`mx-auto flex h-full w-full flex-col px-3 py-2 lg:px-4 ${docked ? 'max-w-none' : 'max-w-3xl'}`}>
        {/* Header: quiet summary + expand/collapse. */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setExpansion({ preference, open: !expanded })}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left hover:bg-surface-2"
            aria-expanded={expanded}
          >
            <FolderOpen size={14} className="shrink-0 text-brand-500" />
            <span className="truncate text-[13px] font-medium text-ink-800">Workspace</span>
            <span className="shrink-0 truncate text-[11px] text-ink-400">{summary}</span>
            <ChevronDown
              size={14}
              className={`ml-auto shrink-0 text-ink-400 transition-transform ${expanded ? 'rotate-180' : ''}`}
            />
          </button>
          <button type="button" onClick={() => { if (!docked) { window.dispatchEvent(new Event('sing:undock-review-panel')); setExpansion({ preference, open: true }) }; setDocked((value) => !value) }} aria-label={docked ? 'Dock workspace below chat' : 'Open workspace side panel'} title={docked ? 'Dock below chat' : 'Open side panel'} className="rounded-md p-1.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700" data-testid="workspace-dock-toggle">
            <ExternalLink size={14} />
          </button>
          {docked && <button type="button" onClick={() => setDocked(false)} aria-label="Close workspace side panel" title="Close side panel" className="rounded-md p-1.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700"><X size={14} /></button>}
        </div>

        {plan && plan.tasks.length > 0 && !allTasksComplete && (
          <div className="mt-1 px-1" data-testid="workspace-progress">
            <div className="flex items-center justify-between gap-3 text-xs text-ink-500">
              <span>{completed} of {plan.tasks.length} complete</span>
              {current && <span className="min-w-0 truncate">{current.status === 'waiting_user' ? 'Waiting on you' : 'Now'}: {current.title}</span>}
            </div>
            <div role="progressbar" aria-label="Task completion" aria-valuemin={0} aria-valuemax={plan.tasks.length} aria-valuenow={completed} className="mt-1 h-1 overflow-hidden rounded-full bg-surface-2">
              <div className="h-full rounded-full bg-brand-500 transition-[width]" style={{ width: `${completed / plan.tasks.length * 100}%` }} />
            </div>
          </div>
        )}

        {expanded && (
          <>
            {showTabs && (
              <div className="mt-1.5 flex gap-1 rounded-lg bg-surface-2 p-0.5" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'tasks'}
                  onClick={() => setTab('tasks')}
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${
                    tab === 'tasks' ? 'bg-surface-1 text-ink-900 shadow-sm' : 'text-ink-500 hover:text-ink-700'
                  }`}
                >
                  <ListChecks size={13} /> Tasks
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'artifacts'}
                  onClick={() => setTab('artifacts')}
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${
                    tab === 'artifacts' ? 'bg-surface-1 text-ink-900 shadow-sm' : 'text-ink-500 hover:text-ink-700'
                  }`}
                >
                  <Clapperboard size={13} /> Artifacts
                </button>
              </div>
            )}

            <div className={`mt-2 min-h-0 flex-1 overflow-y-auto overscroll-contain ${docked ? '' : 'max-h-[30dvh]'}`}>
              {showTasks && plan && (
                <TaskPanel
                  plan={plan}
                  onCancelPlan={onCancelPlan}
                  onClearPlan={onClearPlan}
                  defaultExpanded
                  embedded
                />
              )}

              {showArtifacts && (
                <div className="overflow-hidden rounded-lg border border-surface-2 bg-surface-1" data-testid="documents-panel">
                  {artifacts.length === 0 ? (
                    <div className="px-3 py-6 text-center text-[12px] text-ink-400">
                      No files built in this conversation yet.
                    </div>
                  ) : (
                    <ul className="divide-y divide-surface-2">
                      {artifacts.map((d) => (
                        <ArtifactRow
                          key={d.name}
                          doc={d}
                          onPreview={onPreview}
                          onEdit={onEdit}
                          onDownload={onDownload}
                          onDelete={onDelete}
                        />
                      ))}
                    </ul>
                  )}

                  {editing && (
                    <div className="border-t border-surface-2 px-3 py-2" data-testid="doc-editor">
                      <div className="mb-1 flex items-center gap-2">
                        <FileIcon kind={editing.name.split('.').pop() ?? 'text'} />
                        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-800">
                          {editing.name}
                        </span>
                        <button
                          type="button"
                          onClick={() => onSaveEditing()}
                          className="rounded-md bg-brand-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-brand-700"
                          data-testid="doc-save"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => onCancelEditing()}
                          className="rounded-md border border-surface-3 px-2.5 py-1 text-[11px] text-ink-600 hover:bg-surface-2"
                          data-testid="doc-cancel"
                        >
                          Cancel
                        </button>
                      </div>
                      <textarea
                        value={editing.content}
                        onChange={(e) => onEditingContent(editing.name, e.target.value)}
                        spellCheck={false}
                        className="h-40 w-full resize-y rounded-md border border-surface-3 bg-surface-2 p-2 font-mono text-[12px] text-ink-800 focus:border-brand-500 focus:outline-none"
                        aria-label="Source code"
                        data-testid="doc-editor-textarea"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  )
}

/** One polished artifact row: type icon, name, type badge, hover actions. */
function ArtifactRow({
  doc,
  onPreview,
  onEdit,
  onDownload,
  onDelete,
}: {
  doc: LocalDocument
  onPreview: (d: LocalDocument) => void
  onEdit: (d: LocalDocument) => void
  onDownload: (d: LocalDocument) => void
  onDelete: (name: string) => void
}) {
  const previewable = methodForKind(doc.kind) !== 'binary'
  return (
    <li
      className="group flex items-center gap-3 px-3 py-2 transition-colors hover:bg-surface-2/60"
      data-testid={`artifact-row-${doc.name}`}
    >
      <FileIcon kind={doc.kind} />
      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-800" title={doc.name}>
        {doc.name}
      </span>
      <span className="shrink-0 rounded-full bg-surface-2 px-2 py-px text-[9px] font-medium uppercase tracking-wide text-ink-400">
        {kindLabel(doc.kind)}
      </span>

      <div className="flex shrink-0 items-center gap-0.5">
        {previewable && (
          <button
            type="button"
            onClick={() => onPreview(doc)}
            className="inline-flex items-center gap-1 rounded-md p-1.5 text-ink-600 transition-colors hover:bg-surface-3 hover:text-brand-600 dark:hover:text-brand-400"
            title={`Preview ${doc.name}`}
            aria-label={`Preview ${doc.name}`}
            data-testid={`preview-${doc.name}`}
          >
            <Eye size={14} /><span className="hidden text-xs sm:inline">Preview</span>
          </button>
        )}
        {previewable && (
          <button
            type="button"
            onClick={() => onEdit(doc)}
            className="rounded-md p-1.5 text-ink-400 transition-colors hover:bg-surface-3 hover:text-ink-700"
            title={`Edit ${doc.name}`}
            aria-label="Edit"
          >
            <Pencil size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={() => onDownload(doc)}
          className="inline-flex items-center gap-1 rounded-md p-1.5 text-ink-600 transition-colors hover:bg-surface-3 hover:text-ink-700"
          title={`Export ${doc.name}`}
          aria-label={`Download ${doc.name}`}
          data-testid={`download-${doc.name}`}
        >
          <Download size={14} /><span className="hidden text-xs sm:inline">Export</span>
        </button>
        <button
          type="button"
          onClick={() => onDelete(doc.name)}
          className="rounded-md p-1.5 text-ink-400 transition-colors hover:bg-red-500/10 hover:text-red-500"
          title={`Delete ${doc.name}`}
          aria-label={`Delete ${doc.name}`}
          data-testid={`delete-${doc.name}`}
        >
          <Trash2 size={14} />
        </button>
      </div>
    </li>
  )
}
