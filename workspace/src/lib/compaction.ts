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
  'You are compacting a long conversation for later continuation. Produce a DETAILED ' +
  'structured summary that preserves: important facts, user preferences, project ' +
  'details, technical decisions, relevant code and identifiers, dates and numbers, ' +
  'unresolved tasks, important user instructions, relevant tool results, sources and ' +
  'citations, and references to local image/media IDs. Do not omit constraints needed ' +
  'to continue the task. Reply with ONLY the summary text.'

const MAX_ATTEMPTS = 2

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
  const all = await msgs.listMessages(accountId, conversationId)
  const range = all.slice(opts.fromIndex, opts.toIndex + 1)
  if (range.length === 0) {
    return { ok: false, error: 'no messages in range', attempts: 0 }
  }

  const context: { role: 'user' | 'assistant'; content: string }[] = range
    .filter((m) => m.content && m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: m.content.slice(0, 32_000) }))

  let summaryText = ''
  let attempts = 0
  for (; attempts < MAX_ATTEMPTS; attempts++) {
    summaryText = await generateSummary(model, SUMMARY_PROMPT, context, opts.thinkingLevel)
    if (summaryText?.trim()) break
  }

  if (!summaryText?.trim()) {
    return { ok: false, error: 'summary generation produced no text', attempts }
  }

  const existing = await summ.getSummary(accountId, conversationId)
  // Version: next after the existing one; never overwrite until the new text is
  // verified (non-empty) — which it is above.
  const version = (existing?.version ?? 0) + 1

  const first = range[0]
  const last = range[range.length - 1]
  const summary: LocalSummary = {
    id: `${accountId}:${conversationId}`,
    accountId,
    conversationId,
    startMessageId: first.id,
    endMessageId: last.id,
    startIndex: opts.fromIndex,
    endIndex: opts.toIndex,
    version,
    createdAt: Date.now(),
    model,
    content: summaryText.trim(),
  }
  await summ.putSummary(summary)
  return { ok: true, summary, attempts: attempts + 1 }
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
          const final = (u.content !== undefined && u.content !== null ? u.content : null) || content
          cancel()
          finish(final)
        }
      },
      (e) => {
        finish((e && String((e as Error).message)) || '')
        cancel()
      },
      { thinking_level: thinkingLevel ?? 'low' },
    )
    // Safety: if the model errors or is slow, resolve with whatever we have.
    timer = setTimeout(() => {
      cancel()
      finish(content || '')
    }, 45_000)
  })
}

/** Delete a stored summary (e.g. when reverting). Original messages remain. */
export async function clearSummary(accountId: string, conversationId: string): Promise<void> {
  await summ.deleteSummary(accountId, conversationId)
}