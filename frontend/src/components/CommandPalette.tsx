import { useMemo, useState, type ReactNode } from 'react'
import { Cpu, FolderTree, Menu, MessageSquarePlus, Search, Settings, X } from 'lucide-react'
import type { SidebarConversation } from './Sidebar'

interface CommandPaletteProps {
  open: boolean
  conversations: SidebarConversation[]
  onClose: () => void
  onSelect: (id: number | string) => void
  onNew: () => void
  onSettings: () => void
  onOpenProject?: () => void
  onToggleSidebar?: () => void
  onOpenModel?: () => void
}

export function CommandPalette({ open, conversations, onClose, onSelect, onNew, onSettings, onOpenProject, onToggleSidebar, onOpenModel }: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase()
    const chats = conversations.filter((chat) => !chat.archived)
    return (term ? chats.filter((chat) => chat.title.toLowerCase().includes(term)) : chats).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned)).slice(0, 6)
  }, [conversations, query])
  const showAction = (label: string, hint: string) => {
    const term = query.trim().toLowerCase()
    return !term || `${label} ${hint}`.toLowerCase().includes(term)
  }
  const anyActionMatches = showAction('New chat', 'Start a fresh conversation')
    || showAction('Open settings', 'Personalize Sing')
    || Boolean(onToggleSidebar && showAction('Toggle sidebar', 'Collapse or expand navigation'))
    || Boolean(onOpenModel && showAction('Change model', 'Choose a model and effort'))
    || Boolean(onOpenProject && showAction('Open project files', 'Browse the current workspace'))
  if (!open) return null
  const close = () => { setQuery(''); onClose() }
  const action = (fn: () => void) => { close(); fn() }
  return (
    <div className="fixed inset-0 z-[90] flex items-start justify-center bg-black/35 px-4 pt-[12vh] backdrop-blur-[2px]" onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <section role="dialog" aria-modal="true" aria-label="Command palette" className="w-full max-w-xl overflow-hidden rounded-2xl border border-surface-3 bg-surface-0 shadow-2xl" onKeyDown={(event) => { if (event.key === 'Escape') close() }}>
        <div className="flex items-center gap-3 border-b border-surface-2 px-4">
          <Search size={18} className="shrink-0 text-ink-400" />
          <input autoFocus aria-label="Search chats and actions" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search chats or run an action…" className="h-14 min-w-0 flex-1 bg-transparent text-sm text-ink-900 outline-none placeholder:text-ink-400" />
          <button type="button" onClick={close} aria-label="Close command palette" className="rounded-lg p-2 text-ink-400 hover:bg-surface-2"><X size={16} /></button>
        </div>
        <div className="max-h-[60vh] overflow-y-auto p-2">
          <p className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-ink-400">Actions</p>
          {showAction('New chat', 'Start a fresh conversation') && <PaletteAction icon={<MessageSquarePlus size={15} />} label="New chat" hint="Start a fresh conversation" onClick={() => action(onNew)} />}
          {onOpenProject && showAction('Open project files', 'Browse the current workspace') && <PaletteAction icon={<FolderTree size={15} />} label="Open project files" hint="Browse the current workspace" onClick={() => action(onOpenProject)} />}
          {showAction('Open settings', 'Personalize Sing') && <PaletteAction icon={<Settings size={15} />} label="Open settings" hint="Personalize Sing" onClick={() => action(onSettings)} />}
          {onToggleSidebar && showAction('Toggle sidebar', 'Collapse or expand navigation') && <PaletteAction icon={<Menu size={15} />} label="Toggle sidebar" hint="Collapse or expand navigation" onClick={() => action(onToggleSidebar)} />}
          {onOpenModel && showAction('Change model', 'Choose a model and effort') && <PaletteAction icon={<Cpu size={15} />} label="Change model" hint="Choose a model and effort" onClick={() => action(onOpenModel)} />}
          <p className="px-2 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wide text-ink-400">{query ? 'Matching chats' : 'Recent chats'}</p>
          {matches.map((chat) => <button key={chat.id} type="button" onClick={() => action(() => onSelect(chat.id))} className="flex w-full items-center rounded-lg px-2.5 py-2 text-left text-sm text-ink-700 hover:bg-surface-2"><span className="min-w-0 flex-1 truncate">{chat.title}</span>{chat.pinned && <span className="ml-2 text-[10px] text-brand-600">Pinned</span>}</button>)}
          {!matches.length && query.trim() && !anyActionMatches && <p className="px-2.5 py-3 text-sm text-ink-400">No chats or actions match that search.</p>}
        </div>
        <div className="border-t border-surface-2 px-4 py-2 text-[10px] text-ink-400">Use Ctrl K or ⌘ K to open · Esc to close</div>
      </section>
    </div>
  )
}

function PaletteAction({ icon, label, hint, onClick }: { icon: ReactNode; label: string; hint: string; onClick: () => void }) {
  return <button type="button" onClick={onClick} className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-surface-2"><span className="text-ink-400">{icon}</span><span className="min-w-0 flex-1"><span className="block text-sm text-ink-800">{label}</span><span className="block text-[11px] text-ink-400">{hint}</span></span></button>
}
