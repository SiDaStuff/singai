import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { SingAIMark } from './SingAILogo'
import { suggestedPrompts } from '../lib/suggestions'

export function ChatGreeting({ displayName, assistantName }: { displayName: string; assistantName: string }) {
  const hour = new Date().getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'
  const name = displayName.trim().split(/\s+/)[0]
  return (
    <div className="chat-greeting animate-fade-in flex shrink-0 items-center justify-center gap-3 px-6 text-center">
      <div className="welcome-mark relative shrink-0" title={assistantName}>
        <SingAIMark size={38} variant="idle" />
        <span className="welcome-fleck" aria-hidden="true" />
        <span className="welcome-fleck" aria-hidden="true" />
        <span className="welcome-fleck" aria-hidden="true" />
      </div>
      <h1 className="min-w-0 text-balance tracking-tight text-ink-900 [overflow-wrap:anywhere]">{greeting}{name ? `, ${name}` : ''}</h1>
    </div>
  )
}

export function ChatSuggestions({ projectName, onExample }: {
  projectName?: string
  onExample: (prompt: string) => void
}) {
  const [more, setMore] = useState(false)
  const examples = suggestedPrompts(projectName)
  return (
    <div className="chat-suggestions mx-auto flex max-w-2xl shrink-0 flex-wrap items-center justify-center gap-1 px-4 text-center text-xs text-ink-500" aria-label="Prompt suggestions">
      {examples.slice(0, more ? undefined : 2).map((example) => (
        <button type="button" key={example} onClick={() => onExample(example)} className="rounded-full border border-surface-2 px-3 py-2 hover:bg-surface-1 hover:text-ink-800">{example}</button>
      ))}
      {examples.length > 2 && <button type="button" className="inline-flex items-center gap-1 rounded-full px-3 py-2 hover:bg-surface-1 hover:text-ink-800" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Less' : 'More ideas'}<ChevronDown size={13} className={more ? 'rotate-180' : ''} /></button>}
    </div>
  )
}
