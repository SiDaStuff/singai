import {
  LogOut,
  MessageSquarePlus,
  Moon,
  Sun,
  Pencil,
  Plus,
  Search,
  Settings,
  Shield,
  Trash2,
  Pin,
  PinOff,
  Archive,
  ArchiveRestore,
  FolderTree,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { SingAIMark } from './SingAILogo'
import { SidebarSkeleton } from './ChatSkeleton'
import { useAuth } from '../lib/auth'
import { useTheme } from '../lib/theme'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'
import { searchMessages } from '../lib/storage/search'
import { readAssistantSetup } from '../lib/assistantSetup'

/** A local-first conversation can use a numeric legacy ID or a string UUID. */
export interface SidebarConversation {
  id: number | string
  title: string
  pinned?: boolean
  archived?: boolean
}

interface SidebarProps {
  open: boolean
  onOpen?: () => void
  searchAccount?: string
  onClose: () => void
  conversations: SidebarConversation[]
  activeId: number | string | null
  generatingId?: number | string | null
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
  /** Workspace extension: open the project folder explorer. Omitted in the web
   *  app, so the button never appears there. */
  onOpenProject?: () => void
  /** True while conversations are hydrating from local storage. */
  loading?: boolean
}

export function Sidebar({
  open,
  onOpen,
  searchAccount,
  onClose,
  conversations,
  activeId,
  generatingId,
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
  onOpenProject,
  loading,
}: SidebarProps) {
  const { user, logout } = useAuth()
  const accountLabel = user?.role === 'guest'
    ? readAssistantSetup().name
    : user?.name || user?.username || user?.email || '?'
  const { theme, toggle } = useTheme()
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
        ? String(conversation.title).toLowerCase().includes(term) || matchingChats?.has(String(conversation.id))
        : !!conversation.archived === archiveView)
      .sort((first, second) => Number(!!second.pinned) - Number(!!first.pinned))
  }, [conversations, term, matchingChats, archiveView])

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
            if (menuOpen) {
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
        className={`fixed inset-y-0 left-0 z-40 flex w-[min(22rem,calc(100vw-3rem))] flex-col bg-surface-1 transition-transform duration-200 lg:static lg:w-72 lg:translate-x-0 pt-[var(--safe-top)] pb-[var(--safe-bottom)] lg:py-0 ${
          open ? 'translate-x-0' : '-translate-x-full max-lg:hidden'
        }`}
      >
        <div className="flex items-center justify-between border-b border-surface-2 px-3 py-3">
          <div className="flex items-center gap-2.5">
            <SingAIMark size={26} variant="idle" />
            <span className="text-[15px] font-semibold tracking-tight text-ink-900">Sing AI</span>
          </div>
          <button aria-label="Close sidebar" onClick={onClose} className="h-12 w-12 rounded-lg p-0 text-ink-500 hover:bg-surface-2 lg:hidden">
            <X size={18} />
          </button>
        </div>

        <div className="px-3 py-2">
          <button
            onClick={() => {
              setQuery('')
              setArchiveView(false)
              setTrashView(false)
              if (open) onClose()
              onNew()
            }}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-500"
          >
            <Plus size={16} />
            New chat
          </button>
          {onOpenProject && (
            <button
              onClick={() => {
                onOpenProject()
                if (window.innerWidth < 1024) onClose()
              }}
              className="mt-1.5 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-surface-3 px-3 py-2 text-sm font-medium text-ink-600 transition-colors hover:bg-surface-2"
            >
              <FolderTree size={15} />
              Project files
            </button>
          )}
        </div>

        <div className="px-3 py-2">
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

        {onArchive && (
          <div className="flex items-center justify-between px-4 py-1 text-xs font-medium text-ink-500">
            <span>{query.trim() ? 'Search results' : archiveView ? 'Archived chats' : 'Recent chats'}</span>
            <button className="rounded-lg px-2 py-1.5 text-ink-700 hover:bg-surface-2" onClick={() => { setQuery(''); setArchiveView(!archiveView) }}>
              {archiveView ? 'Show recent' : 'View archive'}
            </button>
          </div>
        )}
        {onRestore && (
          <div className="px-4 py-1">
            <button type="button" onClick={() => setTrashView((value) => !value)} aria-pressed={trashView} className="rounded-lg px-2 py-1.5 text-xs text-ink-700 hover:bg-surface-2">{trashView ? 'Back to conversations' : `Trash (${deletedConversations.length})`}</button>
          </div>
        )}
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
        <nav hidden={trashView} aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
          {loading && conversations.length === 0 ? (
            <SidebarSkeleton />
          ) : filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-ink-400">
              {term && searchAccount && term.length > 1 && !matchingChats ? 'Searching messages…' : term ? 'No matches' : archiveView ? 'No archived chats' : 'No conversations yet'}
            </div>
          ) : (
            filtered.map((c) => (
              <div
                key={c.id}
                className={`conversation-row group flex flex-wrap items-center gap-2 rounded-lg px-2.5 py-2 text-sm lg:flex-nowrap ${
                  c.pinned ? 'bg-brand-500/10 text-ink-900' : ''
                } ${c.id === activeId ? 'bg-surface-2 text-ink-900' : 'text-ink-700 hover:bg-surface-2/60'}`}
              >
                {String(generatingId) === String(c.id) ? <span aria-label="Generating" title="Generating" className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" /> : unreadIds.some((id) => String(id) === String(c.id)) && activeId !== c.id ? <span aria-label="Unread reply" title="Unread reply" className="h-2 w-2 shrink-0 rounded-full bg-brand-500" /> : <MessageSquarePlus size={15} className="shrink-0 text-ink-400" />}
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
                      title={c.title}
                      aria-current={activeId === c.id ? 'page' : undefined}
                      onClick={() => {
                        onSelect(c.id)
                        if (open) onClose()
                      }}
                    >{c.title}</button>
                  )}
                </div>
                {/* Per-conversation actions are ALWAYS visible: hover-only reveal
                    (opacity-0 group-hover:opacity-100) made them undiscoverable on
                    touch devices (Android has no hover). Icon-only + a slightly
                    muted tone keeps the row readable without hiding the controls. */}
                <div className="relative flex w-full shrink-0 items-center justify-end gap-1 [&>button]:flex [&>button]:h-12 [&>button]:w-12 [&>button]:items-center [&>button]:justify-center lg:w-auto lg:gap-0 lg:[&>button]:h-7 lg:[&>button]:w-7">
                  {onPin && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        void mutate(() => onPin(c.id, !c.pinned))
                      }}
                      className={`rounded p-1 hover:bg-surface-3 ${c.pinned ? 'text-brand-600' : 'text-ink-400 hover:text-ink-700'}`}
                      title={c.pinned ? 'Unpin' : 'Pin'}
                    >
                      {c.pinned ? <Pin size={13} /> : <PinOff size={13} />}
                    </button>
                  )}
                  {onArchive && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        void mutate(() => onArchive(c.id, !c.archived))
                      }}
                      className={`rounded p-1 hover:bg-surface-3 ${c.archived ? 'text-brand-600' : 'text-ink-400 hover:text-ink-700'}`}
                      title={c.archived ? 'Unarchive' : 'Archive'}
                    >
                      {c.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
                    </button>
                  )}
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      startRename(c.id, c.title)
                    }}
                    className="rounded p-1 text-ink-400 hover:bg-surface-3 hover:text-ink-700"
                    title="Rename"
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      void remove(c.id)
                    }}
                    className="rounded p-1 text-ink-400 hover:bg-red-500/10 hover:text-red-500"
                    title="Delete"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))
          )}
        </nav>

        <div className="border-t border-surface-2 p-2">
          <button
            onClick={toggle}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink-700 hover:bg-surface-2"
          >
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            {theme === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
          {user?.role === 'admin' && (
            <button
              onClick={() => (window.location.hash = '#/admin')}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink-700 hover:bg-surface-2"
            >
              <Shield size={16} />
              Admin dashboard
            </button>
          )}
          <div className="relative">
            <button
              ref={accountRef}
              onClick={() => setMenuOpen((o) => !o)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink-700 hover:bg-surface-2"
            >
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-500 text-[11px] font-semibold uppercase text-white">
                {accountLabel.charAt(0)}
              </div>
              <span className="flex-1 truncate text-left">
                {accountLabel}
              </span>
            </button>
            {menuOpen && (
              <>
                {/* Click-away layer: the popup must close on any outside click. */}
                <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
                <div
                  role="menu"
                  className="absolute inset-x-2 bottom-full z-20 mb-1 overflow-hidden rounded-xl border border-surface-3 bg-surface-1 py-1 shadow-lg"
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
          <div className="border-t border-surface-2 px-3 py-2 text-[11px] text-ink-400">
            <div className="flex gap-3">
              <a href="#/terms" className="hover:text-ink-300 hover:underline">Terms</a>
              <a href="#/privacy" className="hover:text-ink-300 hover:underline">Privacy</a>
              <a href="#/support" className="hover:text-ink-300 hover:underline" data-testid="support-link">Support</a>
            </div>
          </div>
        </div>
      </aside>
    </>
  )
}
