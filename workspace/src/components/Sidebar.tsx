import { AppLink } from './AppLink'
import { navigate } from '../lib/navigation'
import {
  LogOut,
  FileText,
  MessageSquarePlus,
  Moon,
  Pencil,
  Plus,
  Search,
  Settings,
  Shield,
  Sun,
  Trash2,
  Pin,
  PinOff,
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Monitor,
  FolderTree,
  FolderOpen,
  X,
} from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { LibraryView } from './ChatLibrary'
import { SingAIMark } from './SingAILogo'
import { SidebarSkeleton } from './ChatSkeleton'
import { useAuth } from '../lib/auth'
import { useTheme } from '../lib/theme'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'
import { searchMessages } from '../lib/storage/search'
import { readAssistantSetup } from '../lib/assistantSetup'
import { UpdateBanner, type InstallGuard } from './UpdateBanner'

/** A local-first conversation can use a numeric legacy ID or a string UUID. */
export interface SidebarConversation {
  id: number | string
  title: string
  projectName?: string
  projectGroup?: string
  pinned?: boolean
  archived?: boolean
  generating?: boolean
  unread?: boolean
}

interface SidebarProps {
  open: boolean
  onOpen?: () => void
  searchAccount?: string
  onClose: () => void
  conversations: SidebarConversation[]
  activeId: number | string | null
  generatingId?: number | string | null
  generatingIds?: string[]
  unreadIds?: Array<number | string>
  onSelect: (id: number | string) => void
  onNew: () => void
  deletedConversations?: SidebarConversation[]
  onRestore?: (id: number | string) => void | Promise<void>
  onDeleted: (id: number | string) => void
  onRenamed: (id: number | string, title: string) => void
  onPin?: (id: number | string, pinned: boolean) => void
  onArchive?: (id: number | string, archived: boolean) => void
  onOpenSettings: () => void
  onOpenUpdates?: () => void
  updateGuard?: InstallGuard
  /** True while conversations are hydrating from local storage. */
  loading?: boolean
  onWorkspace?: () => void
  workspaceOpen?: boolean
  workspaceUnread?: boolean
  onLibrary?: (view: LibraryView) => void
  onOpenProject?: () => void
}

export function Sidebar({
  open,
  onOpen,
  searchAccount,
  onClose,
  conversations,
  activeId,
  generatingId,
  generatingIds,
  unreadIds = [],
  onSelect,
  onNew,
  onDeleted,
  deletedConversations = [],
  onRestore,
  onRenamed,
  onPin,
  onArchive,
  onOpenSettings,
  onOpenUpdates,
  updateGuard,
  loading,
  onLibrary,
  onWorkspace,
  workspaceOpen,
  workspaceUnread,
  onOpenProject,
}: SidebarProps) {
  const { user, logout } = useAuth()
  const accountLabel = user?.role === 'guest'
    ? readAssistantSetup().name
    : user?.name || user?.username || user?.email || '?'
  const { mode, setMode } = useTheme()
  const toast = useToast()
  const confirm = useConfirm()
  const [query, setQuery] = useState('')
  const [archiveView, setArchiveView] = useState(false)
  const [trashView, setTrashView] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const drawerRef = useRef<HTMLElement>(null)
  const accountRef = useRef<HTMLButtonElement>(null)
  const focusSearch = useRef(false)
  const drawerTrigger = useRef<HTMLElement | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage.getItem('singai:sidebar-collapsed') === 'true' } catch { return false }
  })
  const [sectionsOpen, setSectionsOpen] = useState(() => {
    try { return window.localStorage.getItem('singai:sidebar-sections-open') !== 'false' } catch { return true }
  })
  const [actionsId, setActionsId] = useState<number | string | null>(null)
  const [showAllChats, setShowAllChats] = useState(false)
  const setSidebarCollapsed = (value: boolean) => {
    setCollapsed(value)
    try { window.localStorage.setItem('singai:sidebar-collapsed', String(value)) } catch { /* storage unavailable */ }
  }
  useEffect(() => {
    const toggle = () => setSidebarCollapsed(!collapsed)
    window.addEventListener('sing:toggle-sidebar', toggle)
    return () => window.removeEventListener('sing:toggle-sidebar', toggle)
  }, [collapsed])
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
      if (document.querySelector('[aria-modal="true"]')) return
      event.preventDefault()
      setMenuOpen(false)
      window.dispatchEvent(new CustomEvent('sing:open-command-palette'))
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [onOpen, open])
  useEffect(() => {
    if (!open || window.innerWidth >= 1024) return
    drawerTrigger.current = document.activeElement as HTMLElement | null
    const frame = requestAnimationFrame(() => {
      if (focusSearch.current) {
        searchRef.current?.focus({ preventScroll: true })
        searchRef.current?.select()
      } else drawerRef.current?.querySelector('button')?.focus({ preventScroll: true })
      focusSearch.current = false
    })
    return () => {
      cancelAnimationFrame(frame)
      drawerTrigger.current?.focus({ preventScroll: true })
    }
  }, [open])
  const [renamingId, setRenamingId] = useState<number | string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const renameInput = useRef<HTMLInputElement>(null)
  const deleteBusy = useRef(false)

  useEffect(() => {
    if (renamingId !== null) renameInput.current?.select()
  }, [renamingId])

  const term = query.trim().toLowerCase()
  const [matchingChats, setMatchingChats] = useState<Set<string> | null>(null)
  useEffect(() => {
    setMatchingChats(null)
    if (!searchAccount || term.length < 2) return
    let cancelled = false
    const timer = setTimeout(() => {
      void searchMessages(searchAccount, term, Infinity).then((results) => {
        if (!cancelled) setMatchingChats(new Set(results.map((result) => result.conversationId)))
      }).catch(() => {
        if (!cancelled) setMatchingChats(new Set())
      })
    }, 220)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [term, searchAccount, conversations])

  const filtered = useMemo(() => {
    return conversations
      .filter((conversation) => term
        ? [conversation.title, conversation.projectGroup, conversation.projectName].some((name) => name?.toLowerCase().includes(term)) || matchingChats?.has(String(conversation.id))
        : !!conversation.archived === archiveView)
      .sort((first, second) => Number(!!second.pinned) - Number(!!first.pinned))
  }, [conversations, term, matchingChats, archiveView])
  const visibleChats = term || archiveView || showAllChats ? filtered : filtered.slice(0, 8)

  const mutate = async (action: () => void) => {
    try {
      await action()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const commitRename = async () => {
    if (renamingId === null) return
    const title = renameValue.trim()
    setRenamingId(null) // exit edit mode regardless of outcome
    if (!title) return
    await mutate(() => onRenamed(renamingId, title))
  }

  const startRename = (id: number | string, title: string) => {
    setRenamingId(id)
    setRenameValue(title)
  }

  const remove = async (id: number | string) => {
    const ok = await confirm(onRestore ? 'Move this conversation to Trash? You can restore it later.' : 'Delete this conversation? This cannot be undone.', {
      title: 'Delete conversation',
      danger: true,
      confirmText: 'Delete',
    })
    if (!ok) return
    if (deleteBusy.current) return
    deleteBusy.current = true
    try {
      await onDeleted(id)
      toast.success(onRestore ? 'Conversation moved to Trash' : 'Conversation deleted')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      deleteBusy.current = false
    }
  }

  return (
    <>
      {/* Mobile overlay */}
      {open && (
        <div className="fixed inset-0 z-30 bg-black/30 lg:hidden" onClick={onClose} />
      )}

      <aside
        ref={drawerRef}
        aria-label="Chat sidebar"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            if (actionsId !== null) setActionsId(null)
            else if (menuOpen) {
              setMenuOpen(false)
              accountRef.current?.focus()
            } else if (renamingId !== null) setRenamingId(null)
            else if (query) setQuery('')
            else if (open) onClose()
          }
          if (event.key !== 'Tab' || !open || window.innerWidth >= 1024) return
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input, a[href]')).filter((element) => element.getClientRects().length)
          const first = controls[0]
          const last = controls.at(-1)
          if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus() }
          else if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus() }
        }}
        className={`fixed inset-y-0 left-0 z-40 flex w-[min(22rem,calc(100vw-3rem))] flex-col border-r border-surface-2 bg-surface-1 transition-[width,transform] duration-200 lg:static lg:translate-x-0 pt-[var(--safe-top)] pb-[var(--safe-bottom)] lg:py-0 ${collapsed ? 'lg:w-[4.25rem]' : 'lg:w-64'} ${
          open ? 'translate-x-0' : '-translate-x-full max-lg:hidden'
        }`}
      >
        <div className={`flex items-center justify-between px-3 pt-3 pb-1 ${collapsed ? 'lg:justify-center lg:px-2' : ''}`}>
          <div className="flex items-center gap-2.5">
            <SingAIMark size={26} variant="idle" />
            <span className={`text-[15px] font-semibold tracking-tight text-ink-900 ${collapsed ? 'lg:hidden' : ''}`}>Sing AI</span>
          </div>
          <div className="flex items-center">
            <button aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={() => setSidebarCollapsed(!collapsed)} className="hidden h-9 w-9 items-center justify-center rounded-lg text-ink-500 hover:bg-surface-2 hover:text-ink-800 lg:inline-flex">{collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}</button>
            <button aria-label="Close sidebar" onClick={onClose} className="h-12 w-12 rounded-lg p-0 text-ink-500 hover:bg-surface-2 lg:hidden"><X size={18} /></button>
          </div>
        </div>

        <nav aria-label="Main navigation" className="space-y-1 px-2 py-2">
          <button
            onClick={() => {
              setQuery('')
              setArchiveView(false)
              setTrashView(false)
              if (open) onClose()
              onNew()
            }}
            title={collapsed ? 'New chat' : undefined}
            className={`inline-flex h-10 w-full items-center gap-2.5 rounded-lg bg-surface-2 px-3 text-sm font-medium text-ink-900 transition-colors hover:bg-surface-3 ${collapsed ? 'lg:justify-center lg:px-0' : ''}`}
          >
            <Plus size={16} />
            <span className={collapsed ? 'lg:hidden' : ''}>New chat</span>
          </button>
          <button type="button" onClick={() => { setSectionsOpen(true); setSidebarCollapsed(false); setArchiveView(false); setTrashView(false) }} title="Chats" aria-label="Show chats" className={`flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-sm text-ink-600 transition-colors hover:bg-surface-2 hover:text-ink-900 ${collapsed ? 'lg:justify-center lg:px-0' : ''}`}><MessageSquarePlus size={16} /><span className={collapsed ? 'lg:hidden' : ''}>Chats</span></button>
          {onLibrary && (['projects', 'files'] as const).map((kind) => {
            const label = kind === 'files' ? 'Library' : 'Projects'
            return <button key={kind} type="button" onClick={() => onLibrary({ kind })} title={label} aria-label={label}
              className={`flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-sm text-ink-700 hover:bg-surface-2 ${collapsed ? 'lg:justify-center lg:px-0' : ''}`}>
              {kind === 'files' ? <FileText size={16} /> : <FolderTree size={16} />}
              <span className={collapsed ? 'lg:hidden' : ''}>{label}</span>
            </button>
          })}
          {onWorkspace && <button type="button" onClick={onWorkspace} title="Workspace" aria-label="Workspace" aria-expanded={!!workspaceOpen} aria-description={workspaceUnread ? 'New workspace updates' : undefined}
            className={`flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-sm text-ink-700 hover:bg-surface-2 ${workspaceOpen ? 'bg-surface-2' : ''} ${collapsed ? 'lg:justify-center lg:px-0' : ''}`}>
            <span className="relative"><FolderOpen size={16} />{workspaceUnread && <span aria-hidden="true" className="workspace-dot" />}</span><span className={collapsed ? 'lg:hidden' : ''}>Workspace</span>
          </button>}
          {onOpenProject && <button type="button" onClick={() => { onOpenProject(); if (window.innerWidth < 1024) onClose() }} title={collapsed ? 'Project files' : undefined} className={`flex h-10 w-full items-center justify-center gap-2 rounded-lg px-3 text-sm text-ink-600 transition-colors hover:bg-surface-2 hover:text-ink-900 ${collapsed ? 'lg:px-0' : ''}`}><FolderTree size={15} /><span className={collapsed ? 'lg:hidden' : ''}>Project files</span></button>}
        </nav>

        <div className={`px-3 pb-2 ${collapsed ? 'lg:hidden' : ''}`}>
          <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-2.5 py-2 focus-within:ring-2 focus-within:ring-brand-500">
            <Search size={15} className="text-ink-400" />
            <input
              ref={searchRef}
              aria-label="Search conversations"
              aria-keyshortcuts="Control+k Meta+k"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search conversations"
              className="min-w-0 flex-1 bg-transparent text-sm text-ink-900 outline-none placeholder:text-ink-400"
            />
            {query ? (
              <button aria-label="Clear search" onClick={() => { setQuery(''); searchRef.current?.focus() }}><X size={16} /></button>
            ) : <kbd className="hidden text-xs text-ink-500 lg:block">{navigator.platform.includes('Mac') ? '⌘K' : 'Ctrl K'}</kbd>}
          </div>
        </div>

        <div className={`flex items-center justify-between px-3 pb-1 pt-2 ${collapsed ? 'lg:hidden' : ''}`}>
          <button type="button" aria-expanded={sectionsOpen} onClick={() => { const next = !sectionsOpen; setSectionsOpen(next); try { window.localStorage.setItem('singai:sidebar-sections-open', String(next)) } catch { /* storage unavailable */ } }} className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left text-xs font-medium text-ink-500 hover:text-ink-700">
            {sectionsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{query.trim() ? 'Search results' : archiveView ? 'Archived chats' : 'Recent chats'}</span>
          </button>
          {onArchive && <button type="button" aria-label={archiveView ? 'Show recent chats' : 'View archived chats'} title={archiveView ? 'Show recent chats' : 'View archived chats'} onClick={() => { setQuery(''); setArchiveView(!archiveView) }} className="rounded-md p-1.5 text-ink-400 hover:bg-surface-2 hover:text-ink-700"><Archive size={14} /></button>}
        </div>
        {trashView && (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2" aria-label="Deleted conversations">
            {deletedConversations.length === 0 && <p className="py-3 text-sm text-ink-500">Trash is empty.</p>}
            {deletedConversations.map((conversation) => (
              <div key={conversation.id} className="flex items-center gap-2 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{conversation.title}</span>
                <button type="button" aria-label={`Restore ${conversation.title}`} onClick={() => void mutate(async () => { await onRestore?.(conversation.id); setTrashView(false) })} className="rounded border border-surface-3 px-2 py-1.5 text-xs text-ink-700 hover:bg-surface-2">Restore</button>
              </div>
            ))}
          </div>
        )}
        <nav hidden={trashView || !sectionsOpen} aria-label="Conversations" className={`min-h-0 flex-1 overflow-y-auto px-2 py-1 ${collapsed ? 'lg:hidden' : ''}`}>
          {loading && conversations.length === 0 ? (
            <SidebarSkeleton />
          ) : filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-ink-400">
              {term && searchAccount && term.length > 1 && !matchingChats ? 'Searching messages…' : term ? 'No matches' : archiveView ? 'No archived chats' : 'No conversations yet'}
            </div>
          ) : (
            visibleChats.map((c, index) => (
              <Fragment key={c.id}>
              {!term && !archiveView && index === 0 && c.pinned && <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-400">Pinned</div>}
              {!term && !archiveView && index > 0 && !!filtered[index - 1].pinned !== !!c.pinned && <div className="px-2.5 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-400">{c.pinned ? 'Pinned' : 'Recent'}</div>}
              {!term && !archiveView && c.projectName && filtered[index - 1]?.projectName !== c.projectName && <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-400"><FolderTree size={11} />{c.projectName}</div>}
              {!term && !archiveView && !c.projectName && filtered[index - 1]?.projectName && <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-400">Other chats</div>}
              <div
                className={`conversation-row group flex flex-wrap items-center gap-2 rounded-lg px-2.5 py-1 text-[13px] lg:flex-nowrap ${
              c.pinned ? 'text-ink-700' : ''
                } ${c.id === activeId ? 'bg-surface-3/70 text-ink-900' : 'text-ink-700 hover:bg-surface-2/60'}`}
              >
                {generatingIds?.includes(String(c.id)) || String(generatingId) === String(c.id) ? <span aria-label="Generating" title="Generating" className="activity-brand shrink-0"><SingAIMark size={15} /></span> : unreadIds.some((id) => String(id) === String(c.id)) && activeId !== c.id ? <span aria-label="Unread reply" title="Unread reply" className="h-2 w-2 shrink-0 rounded-full bg-red-500" /> : null}
                <div className="min-w-0 flex-1">
                  {renamingId === c.id ? (
                    <input
                      ref={renameInput}
                      aria-label="Conversation title"
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter') void commitRename()
                        if (e.key === 'Escape') setRenamingId(null)
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="w-full rounded border border-brand-400 bg-surface-0 px-1.5 py-0.5 text-sm outline-none"
                    />
                  ) : (
                    <button
                      className="block w-full truncate rounded py-1 text-left after:absolute after:inset-0"
                      title={c.projectGroup ? `${c.title} · ${c.projectGroup}` : c.title}
                      aria-current={activeId === c.id ? 'page' : undefined}
                      onClick={() => {
                        onSelect(c.id)
                        if (open) onClose()
                      }}
                    >{c.title}</button>
                  )}
                </div>
                <div className="relative shrink-0">
                  <button type="button" aria-label={`Actions for ${c.title}`} aria-haspopup="menu" aria-expanded={actionsId === c.id} onClick={(event) => { event.stopPropagation(); setActionsId(actionsId === c.id ? null : c.id) }} className="chat-row-actions relative z-[1] inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-400 hover:bg-surface-3 hover:text-ink-800 focus-visible:bg-surface-3"><MoreHorizontal size={16} /></button>
                  {actionsId === c.id && <><button type="button" aria-label="Close conversation actions" className="fixed inset-0 z-10 cursor-default" onClick={() => setActionsId(null)} /><div role="menu" aria-label={`Actions for ${c.title}`} className="absolute right-0 top-full z-20 mt-1 w-44 overflow-hidden rounded-xl border border-surface-3 bg-surface-0 p-1 shadow-xl">
                    {onLibrary && <button role="menuitem" type="button" onClick={() => { setActionsId(null); onLibrary({ kind: 'projects', moveId: String(c.id) }) }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-ink-700 hover:bg-surface-2"><FolderTree size={14} />Move to project</button>}
                    {onPin && <button role="menuitem" type="button" onClick={() => { setActionsId(null); void mutate(() => onPin(c.id, !c.pinned)) }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-ink-700 hover:bg-surface-2">{c.pinned ? <PinOff size={14} /> : <Pin size={14} />}{c.pinned ? 'Unpin chat' : 'Pin chat'}</button>}
                    {onArchive && <button role="menuitem" type="button" onClick={() => { setActionsId(null); void mutate(() => onArchive(c.id, !c.archived)) }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-ink-700 hover:bg-surface-2">{c.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}{c.archived ? 'Unarchive chat' : 'Archive chat'}</button>}
                    <button role="menuitem" type="button" onClick={() => { setActionsId(null); startRename(c.id, c.title) }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-ink-700 hover:bg-surface-2"><Pencil size={14} />Rename</button>
                    <button role="menuitem" type="button" onClick={() => { setActionsId(null); void remove(c.id) }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-red-600 hover:bg-red-500/10"><Trash2 size={14} />Delete</button>
                  </div></>}
                </div>
              </div>
              </Fragment>
            ))
          )}
          {!term && !archiveView && filtered.length > 8 && <button type="button" onClick={() => setShowAllChats((value) => !value)} className="my-1 w-full rounded-lg px-3 py-2 text-left text-xs font-medium text-ink-500 hover:bg-surface-2 hover:text-ink-800">{showAllChats ? 'Show fewer chats' : `Show all ${filtered.length} chats`}</button>}
        </nav>

        {onRestore && (trashView || deletedConversations.length > 0) && (
          <div className={`px-4 py-1 ${collapsed ? 'lg:hidden' : ''}`}>
            <button type="button" onClick={() => setTrashView((value) => !value)} aria-pressed={trashView} className="rounded-lg px-2 py-1.5 text-xs text-ink-700 hover:bg-surface-2">{trashView ? 'Back to conversations' : `Trash (${deletedConversations.length})`}</button>
          </div>
        )}
        {onOpenUpdates && updateGuard && <UpdateBanner collapsed={collapsed} guard={updateGuard} onDetails={onOpenUpdates} />}
        <div className="border-t border-surface-2 p-2">
          <div className="relative">
            <button
              ref={accountRef}
              onClick={() => setMenuOpen((o) => !o)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              title={accountLabel}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink-700 hover:bg-surface-2 ${collapsed ? 'lg:justify-center lg:px-0' : ''}`}
            >
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-3 text-[11px] font-semibold uppercase text-ink-800">
                {accountLabel.charAt(0)}
              </div>
              <span className={`flex-1 truncate text-left ${collapsed ? 'lg:hidden' : ''}`}>
                {accountLabel}
              </span>
            </button>
            {menuOpen && (
              <>
                {/* Click-away layer: the popup must close on any outside click. */}
                <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
                <div
                  role="menu"
                  className={`absolute inset-x-2 bottom-full z-20 mb-1 overflow-hidden rounded-xl border border-surface-3 bg-surface-1 py-1 shadow-lg ${collapsed ? 'lg:inset-x-auto lg:bottom-0 lg:left-full lg:ml-1 lg:w-56' : ''}`}
                >
                  <div className="border-b border-surface-2 px-3 py-2">
                    <div className="truncate text-sm font-medium text-ink-900">
                      {accountLabel}
                    </div>
                    {user?.role !== 'guest' && <div className="truncate text-[11px] text-ink-400">{user?.email}</div>}
                  </div>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      if (open) onClose()
                      onOpenSettings()
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-sm text-ink-700 hover:bg-surface-2"
                  >
                    <Settings size={15} /> Settings
                  </button>
                  {user?.role === 'admin' && <button role="menuitem" onClick={() => { setMenuOpen(false); navigate('/admin') }} className="flex w-full items-center gap-2 px-3 py-2 text-sm text-ink-700 hover:bg-surface-2"><Shield size={15} /> Admin dashboard</button>}
                  <div className="border-t border-surface-2 px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-ink-400">Appearance</div>
                  {[{ id: 'light', label: 'Light', icon: Sun }, { id: 'dark', label: 'Dark', icon: Moon }, { id: 'system', label: 'Match system', icon: Monitor }].map(({ id, label, icon: Icon }) => <button key={id} role="menuitemradio" aria-checked={mode === id} onClick={() => { setMode(id as 'light' | 'dark' | 'system'); setMenuOpen(false) }} className={`flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-surface-2 ${mode === id ? 'text-brand-600' : 'text-ink-700'}`}><Icon size={15} />{label}</button>)}
                  {user?.role !== 'guest' && <button
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      void logout()
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-sm text-red-500 hover:bg-red-500/10"
                  >
                    <LogOut size={15} /> Sign out
                  </button>}
                </div>
              </>
            )}
          </div>
          <div className={`border-t border-surface-2 px-3 py-2 text-[11px] text-ink-400 ${collapsed ? 'lg:hidden' : ''}`}>
            <div className="flex gap-3">
              <AppLink href="/terms" className="hover:text-ink-300 hover:underline">Terms</AppLink>
              <AppLink href="/privacy" className="hover:text-ink-300 hover:underline">Privacy</AppLink>
              <AppLink href="/support" className="hover:text-ink-300 hover:underline" data-testid="support-link">Support</AppLink>
            </div>
          </div>
        </div>
      </aside>
    </>
  )
}
