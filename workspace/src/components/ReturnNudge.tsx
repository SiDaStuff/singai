import { useEffect, useRef, useState } from 'react'
import { useChatUi } from '../lib/chatUi'
import { shouldSuggestContinuation } from '../lib/continuation'
import { listConversations } from '../lib/storage/conversations'
import { latestPlan } from '../lib/storage/taskPlans'

export function ReturnNudge({ accountId, busy, onContinue }: {
  accountId: string
  busy: boolean
  onContinue: (conversationId: string) => void
}) {
  const ui = useChatUi()
  const [suggestion, setSuggestion] = useState<{ id: string; title: string; remaining: number } | null>(null)
  const busyRef = useRef(busy)
  useEffect(() => {
    busyRef.current = busy
    if (busy) queueMicrotask(() => setSuggestion(null))
  }, [busy])
  useEffect(() => {
    let cancelled = false
    let checking = false
    const seenKey = `singai:lastseen:${accountId}`
    const shownKey = `singai:lastnudge:${accountId}`
    const readTime = (key: string): number | null => {
      const value = localStorage.getItem(key)
      return value === null ? null : Number(value)
    }
    const markAway = () => {
      try { localStorage.setItem(seenKey, String(Date.now())) } catch { /* optional */ }
    }
    const hidden = () => document.visibilityState === 'hidden'
    const check = async () => {
      if (!ui.continuationNudges || checking || busyRef.current || hidden()) return
      checking = true
      try {
        const now = new Date()
        if (!shouldSuggestContinuation(now, readTime(seenKey), readTime(shownKey))) return
        const conversations = (await listConversations(accountId)).filter((conversation) => !conversation.archived)
        for (const conversation of conversations.slice(0, 8)) {
          const plan = await latestPlan(accountId, conversation.id)
          if (!plan || ['completed', 'cancelled', 'failed'].includes(plan.status)) continue
          const remaining = plan.tasks.filter((task) => ['queued', 'ready', 'in_progress', 'reviewing', 'waiting_user'].includes(task.status)).length
          if (!remaining) continue
          if (cancelled || busyRef.current || hidden()) return
          localStorage.setItem(shownKey, String(now.getTime()))
          setSuggestion({ id: conversation.id, title: conversation.title, remaining })
          return
        }
      } catch { /* Suggestions must never block the chat when storage is unavailable. */ }
      finally { checking = false }
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { markAway(); setSuggestion(null) }
      else void check()
    }
    void check()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', markAway)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', markAway)
    }
  }, [accountId, ui.continuationNudges])
  if (!suggestion || !ui.continuationNudges || busy) return null
  return (
    <aside className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 py-2 text-xs text-ink-700" aria-label="Continue unfinished work">
      <p className="min-w-0 flex-1">Continue when you are ready: <strong>{suggestion.title}</strong> · {suggestion.remaining} {suggestion.remaining === 1 ? 'task' : 'tasks'} remaining.</p>
      <button type="button" className="rounded border border-surface-3 px-3 py-1.5 hover:bg-surface-2" onClick={() => { onContinue(suggestion.id); setSuggestion(null) }}>Continue</button>
      <button type="button" aria-label="Dismiss continue suggestion" className="rounded px-2 py-1.5 hover:bg-surface-2" onClick={() => setSuggestion(null)}>Dismiss</button>
    </aside>
  )
}
