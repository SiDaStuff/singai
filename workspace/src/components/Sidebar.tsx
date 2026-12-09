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
import { useEffect, useRef, useState } from 'react'
import { SingAIMark } from './SingAILogo'
import { SidebarSkeleton } from './ChatSkeleton'
import { useAuth } from '../lib/auth'
import { useTheme } from '../lib/theme'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'

/** A conversation in the sidebar: server conversations are numeric, local-first
 *  conversations use string UUIDs. Both expose `id`/`title`. */
export interface SidebarConversation {
  id: number | string
  title: string
  pinned?: boolean
  archived?: boolean
}

interface SidebarProps {
  open: boolean
  onClose: () => void
  conversations: SidebarConversation[]
  activeId: number | string | null
  onSelect: (id: number | string) => void
  onNew: () => void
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
  onClose,
  conversations,
  activeId,
  onSelect,
  onNew,
  onDeleted,
  onRenamed,
  onPin,
  onArchive,
  onOpenSettings,
  onOpenProject,
  loading,
}: SidebarProps) {
  const { user, logout } = useAuth()
  const { theme, toggle } = useTheme()
  const toast = useToast()
  const confirm = useConfirm()
  const [query, setQuery] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [renamingId, setRenamingId] = useState<number | string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const renameInput = useRef<HTMLInputElement>(null)
  const deleteBusy = useRef(false)

  useEffect(() => {
    if (renamingId !== null) renameInput.current?.select()
  }, [renamingId])

  const filtered = conversations
    .filter((c) => String(c.title).toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))

  const commitRename = async () => {
    if (renamingId === null) return
    const title = renameValue.trim()
    setRenamingId(null) // exit edit mode regardless of outcome
    if (!title) return
    onRenamed(renamingId, title)
  }

  const startRename = (id: number | string, title: string) => {
    setRenamingId(id)
    setRenameValue(title)
  }

  const remove = async (id: number | string) => {
    const ok = await confirm('Delete this conversation? This cannot be undone.', {
      title: 'Delete conversation',
      danger: true,
      confirmText: 'Delete',
    })
    if (!ok) return
    if (deleteBusy.current) return
    deleteBusy.current = true
    try {
      await onDeleted(id)
      toast.success('Conversation deleted')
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
        className={`fixed inset-y-0 left-0 z-40 flex w-[min(22rem,calc(100vw-3rem))] flex-col bg-surface-1 transition-transform duration-200 lg:static lg:w-72 lg:translate-x-0 pt-[var(--safe-top)] pb-[var(--safe-bottom)] lg:py-0 ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex items-center justify-between border-b border-surface-2 px-3 py-3">
          <div className="flex items-center gap-2.5">
            <SingAIMark size={26} variant="idle" />
            <span className="text-[15px] font-semibold tracking-tight text-ink-900">Sing AI</span>
          </div>
          <button onClick={onClose} className="rounded-lg p-2 text-ink-500 hover:bg-surface-2 lg:hidden">
            <X size={18} />
          </button>
        </div>

        <div className="px-3 py-2">
          <button
            onClick={onNew}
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
          <div className="flex items-center gap-2 rounded-lg bg-surface-2 px-2.5 py-2">
            <Search size={15} className="text-ink-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search conversations"
              className="w-full bg-transparent text-sm text-ink-900 outline-none placeholder:text-ink-400"
            />
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-2 py-1">
          {loading && conversations.length === 0 ? (
            <SidebarSkeleton />
          ) : filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-ink-400">
              {conversations.length === 0 ? 'No conversations yet' : 'No matches'}
            </div>
          ) : (
            filtered.map((c) => (
              <div
                key={c.id}
                className={`group flex cursor-pointer flex-wrap items-center gap-2 rounded-lg px-2.5 py-2 text-sm lg:flex-nowrap ${
                  c.pinned ? 'bg-brand-500/10 text-ink-900' : ''
                } ${c.id === activeId ? 'bg-surface-2 text-ink-900' : 'text-ink-700 hover:bg-surface-2/60'}`}
                onClick={() => {
                  onSelect(c.id)
                  if (window.innerWidth < 1024) onClose()
                }}
              >
                <MessageSquarePlus size={15} className="shrink-0 text-ink-400" />
                <div className="min-w-0 flex-1">
                  {renamingId === c.id ? (
                    <input
                      ref={renameInput}
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename()
                        if (e.key === 'Escape') setRenamingId(null)
                      }}
                      onClick={(e) => e.stopPropagation()}
                      className="w-full rounded border border-brand-400 bg-surface-0 px-1.5 py-0.5 text-sm outline-none"
                    />
                  ) : (
                    <div className="truncate">{c.title}</div>
                  )}
                </div>
                {/* Per-conversation actions are ALWAYS visible: hover-only reveal
                    (opacity-0 group-hover:opacity-100) made them undiscoverable on
                    touch devices (Android has no hover). Icon-only + a slightly
                    muted tone keeps the row readable without hiding the controls. */}
                <div className="flex w-full shrink-0 items-center justify-end gap-1 [&>button]:flex [&>button]:h-12 [&>button]:w-12 [&>button]:items-center [&>button]:justify-center lg:w-auto lg:gap-0.5 lg:[&>button]:h-auto lg:[&>button]:w-auto">
                  {onPin && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        onPin(c.id, !c.pinned)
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
                        onArchive(c.id, !c.archived)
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
              onClick={() => setMenuOpen((o) => !o)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink-700 hover:bg-surface-2"
            >
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-500 text-[11px] font-semibold uppercase text-white">
                {(user?.name || user?.username || user?.email || '?').charAt(0)}
              </div>
              <span className="flex-1 truncate text-left">
                {user?.name || user?.username || user?.email}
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
                      {user?.name || user?.username}
                    </div>
                    <div className="truncate text-[11px] text-ink-400">{user?.email}</div>
                  </div>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      onOpenSettings()
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-sm text-ink-700 hover:bg-surface-2"
                  >
                    <Settings size={15} /> Settings
                  </button>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      void logout()
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-sm text-red-500 hover:bg-red-500/10"
                  >
                    <LogOut size={15} /> Sign out
                  </button>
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