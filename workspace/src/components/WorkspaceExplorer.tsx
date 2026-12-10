// Workspace extension: the project folder explorer + code viewer.
//
// This is an EXTENSION of the Sing AI interface, not a replacement of it: it
// opens from the sidebar as a modal, styled exactly like the existing Sing AI
// modals (SettingsModal / StorageModal) and reusing the app's SyntaxBlock for
// code display. The chat experience is untouched — this adds project navigation
// alongside it.
import { useCallback, useEffect, useState } from 'react'
import { ChevronRight, FileCode2, FolderOpen, RefreshCw, X, Copy, Check } from 'lucide-react'
import { workspaceApi, type FileContent, type TreeNode, type WorkspaceInfo } from '../lib/workspaceBridge'
import { setProject } from '../lib/projectTools'
import { SyntaxBlock } from './SyntaxBlock'

const backdrop = 'fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4'

/** Map a file name to a Prism language id for highlighting. */
function languageFor(name: string): string {
  const ext = name.toLowerCase().includes('.') ? name.toLowerCase().split('.').pop()! : ''
  const map: Record<string, string> = {
    rs: 'rust', ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx',
    mjs: 'javascript', cjs: 'javascript', py: 'python', go: 'go', rb: 'ruby',
    java: 'java', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
    json: 'json', toml: 'toml', yaml: 'yaml', yml: 'yaml', md: 'markdown',
    css: 'css', scss: 'scss', html: 'markup', xml: 'markup', sql: 'sql',
    sh: 'bash', ps1: 'powershell', bat: 'batch', dockerfile: 'docker',
  }
  return map[ext] ?? 'text'
}

/** A compact file-kind indicator matching the sidebar's icon weight. */
function nodeIcon(node: TreeNode) {
  if (node.is_dir) return <FolderOpen size={14} className="shrink-0 text-brand-500" />
  return <FileCode2 size={14} className="shrink-0 text-ink-400" />
}

function TreeRow({
  node,
  depth,
  activeRel,
  onOpen,
}: {
  node: TreeNode
  depth: number
  activeRel: string | null
  onOpen: (node: TreeNode) => void
}) {
  const [open, setOpen] = useState(depth === 0)
  if (node.is_dir) {
    return (
      <div>
        <button
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-sm text-ink-700 hover:bg-surface-2"
          style={{ paddingLeft: 8 + depth * 14 }}
        >
          <ChevronRight size={13} className={`shrink-0 text-ink-400 transition-transform ${open ? 'rotate-90' : ''}`} />
          {nodeIcon(node)}
          <span className="truncate font-medium">{node.name}</span>
        </button>
        {open &&
          node.children?.map((child) => (
            <TreeRow key={child.rel} node={child} depth={depth + 1} activeRel={activeRel} onOpen={onOpen} />
          ))}
      </div>
    )
  }
  const active = node.rel === activeRel
  return (
    <button
      onClick={() => onOpen(node)}
      title={node.rel}
      className={`flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-sm ${
        active ? 'bg-brand-500/10 text-brand-600 dark:text-brand-300' : 'text-ink-700 hover:bg-surface-2'
      }`}
      style={{ paddingLeft: 27 + depth * 14 }}
    >
      {nodeIcon(node)}
      <span className="truncate">{node.name}</span>
    </button>
  )
}

export function WorkspaceExplorer({
  onClose,
  onProjectChanged,
  embedded = false,
}: {
  onClose: () => void
  onProjectChanged?: (ws: WorkspaceInfo) => void
  embedded?: boolean
}) {
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null)
  const [tree, setTree] = useState<TreeNode[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [file, setFile] = useState<FileContent | null>(null)
  const [copied, setCopied] = useState(false)

  const loadTree = useCallback(async (ws: WorkspaceInfo) => {
    setWorkspace(ws)
    setLoading(true)
    setTree(null)
    setFile(null)
    // Register the project so the AI's read-only project tools are scoped to it.
    void setProject(ws)
    try {
      setTree(await workspaceApi.listTree())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  // Restore the last project on open.
  useEffect(() => {
    void (async () => {
      try {
        const ws = await workspaceApi.getWorkspace()
        if (ws) await loadTree(ws)
        else setLoading(false)
      } catch {
        setLoading(false)
      }
    })()
  }, [loadTree])

  const openFolder = async () => {
    setError(null)
    try {
      const ws = await workspaceApi.openFolder()
      if (ws) {
        onProjectChanged?.(ws)
        await loadTree(ws)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const openFile = async (node: TreeNode) => {
    setError(null)
    try {
      setFile(await workspaceApi.readFile(node.rel))
      setCopied(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const copy = async () => {
    if (!file) return
    try {
      await navigator.clipboard.writeText(file.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard may be unavailable */
    }
  }

  return (
    <div className={embedded ? 'h-full min-h-0' : backdrop} onClick={embedded ? undefined : onClose}>
      <div
        className={embedded ? 'flex h-full min-h-0 w-full overflow-hidden border-l border-surface-2 bg-surface-1' : 'flex h-[85vh] w-full max-w-5xl overflow-hidden rounded-2xl border border-surface-3 bg-surface-1 shadow-xl'}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Explorer column */}
        <div className="flex w-72 shrink-0 flex-col border-r border-surface-2">
          <div className="flex items-center justify-between border-b border-surface-2 px-3 py-2.5">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-ink-900">
                {workspace?.name ?? 'Project'}
              </div>
              <div className="truncate text-[11px] text-ink-400" title={workspace?.path}>
                {workspace?.path ?? 'No folder open'}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {workspace && (
                <button
                  onClick={() => workspace && void loadTree(workspace)}
                  className="rounded p-1.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700"
                  title="Refresh"
                >
                  <RefreshCw size={14} />
                </button>
              )}
              <button
                onClick={() => void openFolder()}
                className="rounded p-1.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700"
                title={workspace ? 'Switch folder' : 'Open folder'}
              >
                <FolderOpen size={14} />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-1.5 py-2">
            {loading ? (
              <div className="px-3 py-4 text-sm text-ink-400">Loading…</div>
            ) : !workspace ? (
              <div className="px-3 py-6 text-center text-sm text-ink-400">
                <p className="mb-3">Open a project folder to browse its files.</p>
                <button
                  onClick={() => void openFolder()}
                  className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-500"
                >
                  <FolderOpen size={15} /> Open folder
                </button>
              </div>
            ) : tree && tree.length === 0 ? (
              <div className="px-3 py-4 text-sm text-ink-400">No files to show.</div>
            ) : (
              tree?.map((node) => (
                <TreeRow key={node.rel} node={node} depth={0} activeRel={file?.rel ?? null} onOpen={(n) => void openFile(n)} />
              ))
            )}
          </div>
        </div>

        {/* Viewer column */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-surface-2 px-4 py-2.5">
            <span className="min-w-0 truncate font-mono text-xs text-ink-500" title={file?.rel}>
              {file?.rel ?? 'Select a file'}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {file && (
                <button
                  onClick={() => void copy()}
                  className="inline-flex items-center gap-1 rounded p-1.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700"
                  title="Copy file contents"
                >
                  {copied ? <Check size={14} className="text-brand-500" /> : <Copy size={14} />}
                </button>
              )}
              <button
                onClick={onClose}
                className="rounded p-1.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700"
                title="Close"
                aria-label="Close project explorer"
                >
                <X size={16} />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-auto">
            {error ? (
              <div className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">
                {error}
              </div>
            ) : file ? (
              <SyntaxBlock lang={languageFor(file.name)} code={file.content} />
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-ink-400">
                {workspace ? 'Select a file to view it here.' : 'No project open.'}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
