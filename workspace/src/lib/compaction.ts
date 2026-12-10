// Automatic conversation compaction (Part 2, 7): generates a summary of older
// messages through the STATELESS inference endpoint, saves it locally as a
// versioned record, and never deletes the original messages. Bounded retries;
// only overwrites a valid summary after the new one is verified.

import * as msgs from './storage/messages'
import * as summ from './storage/summaries'
import { inferChat } from './api'
import { newId, type LocalSummary } from './storage/interface'

export interface CompactionResult {
  ok: boolean
  summary?: LocalSummary
  error?: string
  attempts: number
}

const SUMMARY_PROMPT =
  'You are compacting a long conversation for later continuation. Reply with ONLY a structured handoff using exactly these headings, ' +
  'each filled from the conversation (write "none recorded" when a heading has no content):\n' +
  '## Goal\n## Constraints and user instructions\n## Decisions taken\n## Changed files and identifiers\n' +
  '## Checks run and their results\n## Unresolved failures and next actions\n## Facts, preferences, dates, numbers, sources and local media IDs\n' +
  'Preserve relevant code and citations verbatim where needed. Do not invent facts.'

const MAX_ATTEMPTS = 2
const activeCompactions = new Set<string>()

/**
 * Generate + store a summary for the older messages in a conversation.
 * `model` is the user-facing model id (sent to the stateless endpoint).
 */
export async function compactConversation(
  accountId: string,
  conversationId: string,
  model: string,
  opts: {
    // Zero-based inclusive range of messages to summarize.
    fromIndex: number
    toIndex: number
    thinkingLevel?: string
  },
): Promise<CompactionResult> {
  const key = JSON.stringify([accountId, conversationId])
  if (activeCompactions.has(key)) return { ok: false, error: 'compaction already in progress', attempts: 0 }
  activeCompactions.add(key)
  try {
  const all = await msgs.listMessages(accountId, conversationId)
  const existing = await summ.getSummary(accountId, conversationId)
  if (!Number.isInteger(opts.fromIndex) || !Number.isInteger(opts.toIndex) || opts.fromIndex < 0 || opts.toIndex >= all.length || opts.fromIndex > opts.toIndex) {
    return { ok: false, error: 'invalid message range', attempts: 0 }
  }
  const incremental = !!existing && opts.fromIndex === existing.endIndex + 1 && all[existing.endIndex]?.id === existing.endMessageId
  if (opts.fromIndex !== 0 && !incremental) return { ok: false, error: 'summary coverage must be contiguous from the start', attempts: 0 }
  const range = all.slice(opts.fromIndex, opts.toIndex + 1)
  const context: { role: 'user' | 'assistant'; content: string }[] = []
  if (incremental) context.push({ role: 'user', content: `[Earlier conversation summary]\n${existing!.content}` })
  context.push(...range.filter((m) => m.content && m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: m.content })))

  let summaryText = ''
  let attempts = 0
  for (; attempts < MAX_ATTEMPTS; attempts++) {
    summaryText = await generateSummary(model, SUMMARY_PROMPT, context, opts.thinkingLevel)
    if (summaryText?.trim()) break
  }

  if (!summaryText?.trim()) {
    return { ok: false, error: 'summary generation produced no text', attempts }
  }

  // Version: next after the existing one; never overwrite until the new text is
  // verified (non-empty) — which it is above.
  const version = (existing?.version ?? 0) + 1

  const first = range[0]
  const last = range[range.length - 1]
  const summary: LocalSummary = {
    id: `${accountId}:${conversationId}`,
    accountId,
    conversationId,
    startMessageId: incremental ? existing!.startMessageId : first.id,
    endMessageId: last.id,
    startIndex: incremental ? existing!.startIndex : opts.fromIndex,
    endIndex: opts.toIndex,
    version,
    createdAt: Date.now(),
    model,
    content: summaryText.trim(),
  }
  await summ.putSummary(summary)
  return { ok: true, summary, attempts: attempts + 1 }
  } finally {
    activeCompactions.delete(key)
  }
}

async function generateSummary(
  model: string,
  prompt: string,
  context: { role: 'user' | 'assistant'; content: string }[],
  thinkingLevel?: string,
): Promise<string> {
  return new Promise((resolve) => {
    let content = ''
    let timer: ReturnType<typeof setTimeout> | undefined = undefined
    let finished = false
    let cancel: () => void = () => {}
    const finish = (final: string) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      resolve(final)
    }
    cancel = inferChat(
      newId(), // throwaway conversation id (stateless; nothing persisted)
      model,
      prompt,
      context,
      (u) => {
        if (u.type === 'delta') content += u.text ?? ''
        else if (u.type === 'done') {
          // Terminal: resolve immediately (previously every summary was delayed 45s).
          const final = u.status === 'success' && (!u.finish_reason || u.finish_reason === 'stop')
            ? (u.content || content) : ''
          finish(final)
          cancel()
        }
      },
      () => {
        finish('')
        cancel()
      },
      { thinking_level: thinkingLevel ?? 'low' },
    )
    // A timeout is not a successful summary, even if partial text arrived.
    if (!finished) timer = setTimeout(() => {
      finish('')
      cancel()
    }, 45_000)
  })
}

/** Delete a stored summary (e.g. when reverting). Original messages remain. */
export async function clearSummary(accountId: string, conversationId: string): Promise<void> {
  await summ.deleteSummary(accountId, conversationId)
}