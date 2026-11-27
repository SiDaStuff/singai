// Local-first chat lifecycle: drive a turn against the stateless infer endpoint,
// persisting the conversation to IndexedDB. The server never stores the content.

import * as conv from './storage/conversations'
import * as msgs from './storage/messages'
import * as att from './storage/attachments'
import { inferChat, type StreamUpdate, type AttachmentInput, type ContextMsg } from './api'
import { newId, type LocalConversation, type LocalMessage, type LocalAttachment } from './storage/interface'

export interface LocalTurnInput {
  accountId: string | number
  conversationId: string
  model: string
  message: string
  thinkingLevel: string
  attachments?: AttachmentInput[]
}

export interface LocalTurnHandles {
  cancel: () => void
}

/** Create or fetch a local conversation header for an account. */
export async function ensureConversation(
  accountId: string | number,
  id: string,
): Promise<LocalConversation> {
  const existing = await conv.getConversation(accountId, id)
  if (existing) return existing
  const now = Date.now()
  const c: LocalConversation = {
    id,
    accountId: String(accountId),
    title: 'New conversation',
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  }
  await conv.putConversation(accountId, c)
  return c
}

/** Save an uploaded/generated image Blob to IndexedDB for this conversation. */
export async function saveAttachment(
  accountId: string | number,
  conversationId: string,
  a: { kind: 'upload' | 'generated'; name: string; mime: string; blob: Blob },
): Promise<LocalAttachment> {
  const record: LocalAttachment = {
    id: newId(),
    accountId: String(accountId),
    conversationId,
    kind: a.kind,
    name: a.name,
    mime: a.mime,
    size: a.blob.size,
    blob: a.blob,
    createdAt: Date.now(),
  }
  await att.putAttachment(accountId, record)
  return record
}

/** Build the provider context (prior user/assistant messages) from IndexedDB. */
export async function buildContext(
  accountId: string | number,
  conversationId: string,
  excludeLastUser?: string,
): Promise<ContextMsg[]> {
  const rows = await msgs.listMessages(accountId, conversationId)
  const ctx: ContextMsg[] = []
  for (const m of rows) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    if (!m.content) continue
    // Skip the just-added user message if the caller already sent it.
    if (excludeLastUser && m.role === 'user' && m.id === excludeLastUser) continue
    ctx.push({ role: m.role, content: m.content.slice(0, 64_000) })
  }
  return ctx
}

/** Start a local-first turn. Saves the user message, calls infer, and streams. */
export function startLocalTurn(
  input: LocalTurnInput,
  onEvent: (u: StreamUpdate) => void,
  onError: (e: Error) => void,
  onCommitDone?: (assistantId: string, assistantContent: string) => void,
): LocalTurnHandles {
  const accountId = String(input.accountId)
  const convId = input.conversationId
  const userMsgId = newId()
  const assistantId = newId()
  // Cancel may be requested before context assembly finishes; store it.
  let activeCancel: (() => void) | null = null
  let cancelled = false

  // Save the user message locally before context assembly so the send cannot race
  // its own IndexedDB write. A failure is surfaced and inference is not started;
  // otherwise the assistant response could succeed while the prompt is lost.
  void (async () => {
    try {
      await ensureConversation(accountId, convId)
      const now = Date.now()
      const userMsg: LocalMessage = {
        id: userMsgId,
        accountId,
        conversationId: convId,
        role: 'user',
        content: input.message.trim() || (input.attachments?.length ? '[attachment]' : ''),
        createdAt: now,
      }
      await msgs.putMessage(accountId, userMsg)
      if (input.attachments) {
        for (const a of input.attachments) {
          await saveAttachment(accountId, convId, {
            kind: 'upload',
            name: a.name,
            mime: a.mime,
            blob: dataUrlToBlob(a.dataUrl, a.mime),
          })
        }
      }
      if (cancelled) return

      const context = await buildContext(accountId, convId, userMsgId)
      if (cancelled) return

      let assistantContent = ''
      const assistantTokens = { input: 0, output: 0 }
      activeCancel = inferChat(
        convId,
        input.model,
        input.message,
        context,
        (u) => {
          if (u.type === 'delta') {
            assistantContent += u.text ?? ''
            void msgs.putMessage(accountId, {
              id: assistantId,
              accountId,
              conversationId: convId,
              role: 'assistant',
              content: assistantContent,
              createdAt: Date.now(),
            })
          } else if (u.type === 'done' && u.content !== undefined) {
            assistantContent = u.content || assistantContent
            void (async () => {
              const now = Date.now()
              await msgs.putMessage(accountId, {
                id: assistantId,
                accountId,
                conversationId: convId,
                role: 'assistant',
                content: assistantContent,
                inputTokens: assistantTokens.input || undefined,
                outputTokens: assistantTokens.output || undefined,
                createdAt: now,
              })
              const head = input.message.trim().slice(0, 60) || 'New conversation'
              const c = await conv.getConversation(accountId, convId)
              if (c) {
                if (!c.title || c.title === 'New conversation') c.title = head
                c.updatedAt = now
                await conv.putConversation(accountId, c)
              }
            })()
            onCommitDone?.(assistantId, assistantContent)
          }
          onEvent(u)
        },
        onError,
        { thinking_level: input.thinkingLevel, attachments: input.attachments },
      )
    } catch (e) {
      if (!cancelled) onError(e instanceof Error ? e : new Error(String(e)))
    }
  })()

  return {
    cancel: () => {
      cancelled = true
      if (activeCancel) activeCancel()
    },
  }
}

/** Convert a base64 data URL back to a Blob. */
export function dataUrlToBlob(dataUrl: string, mime: string): Blob {
  const comma = dataUrl.indexOf(',')
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
  try {
    const bin = atob(base64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new Blob([bytes], { type: mime })
  } catch {
    return new Blob([], { type: mime })
  }
}