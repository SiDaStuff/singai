import { useEffect, useRef, useState } from 'react'
import { Menu, ChevronDown } from 'lucide-react'
import {
  convApi,
  metaApi,
  streamChat,
  type Conversation,
  type LimitInfo,
  type Message,
  type ModelInfo,
  type ToolActivity,
} from '../lib/api'
import { Composer, type PendingAttachment } from '../components/Composer'
import { MessageBubble } from '../components/MessageBubble'
import { Sidebar } from '../components/Sidebar'
import { SettingsModal } from '../components/SettingsModal'
import { SingAIMark } from '../components/SingAILogo'
import { useAuth } from '../lib/auth'
import { useChatUi } from '../lib/chatUi'
import { useToast } from '../lib/toast'
import { errorMessage } from '../lib/mutation'
import { useSmartScroll } from '../lib/useSmartScroll'
import { useScreenWakeLock } from '../lib/useScreenWakeLock'
import { VerificationBanner } from '../components/VerificationBanner'

interface LocalMessage extends Message {
  streaming?: boolean
  pending?: boolean
  /** True when the generation for this assistant message failed. */
  failed?: boolean
  /** A specific, user-facing failure reason (e.g. a provider error message). */
  errorMessage?: string
  /** Accumulated reasoning/thinking text streamed live (not persisted as content). */
  thinking?: string
  /** True while thinking deltas are still arriving (page turns off on first content). */
  thinkingActive?: boolean
  /** Model-generated short "what it is doing" title for the current thinking. */
  thinkingTitle?: string
  /** Tool activity observed during this assistant turn, in order (brand-colored UI). */
  toolActivity?: ToolActivity[]
  /** Image data/URLs the user attached to a user message (shown above their text). */
  images?: string[]
  /** Generated/output images produced by image tools during an assistant turn. */
  outputImages?: string[]
  /** True while an image tool is generating (shows a loading note instead of the image). */
  imaging?: boolean
  /** A live "Connection lost" banner while a network blip is being handled. */
  reconnectNotice?: string
}

export function ChatPage() {
  const { user } = useAuth()
  const chatUi = useChatUi()
  const toast = useToast()
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [messages, setMessages] = useState<LocalMessage[]>([])
  const [models, setModels] = useState<ModelInfo[]>([])
  const [limits, setLimits] = useState<LimitInfo | null>(null)
  const [model, setModel] = useState('')
  const [headerEffort, setHeaderEffort] = useState('low')
  const [streaming, setStreaming] = useState(false)
  useScreenWakeLock(streaming)
  /** The last image the user attached in this active conversation (browser
   *  session memory only — cleared when switching conversations or closing the
   *  tab). Lets them re-use it for a follow-up edit without re-uploading. */
  const [lastUserImage, setLastUserImage] = useState<{ src: string; name: string; mime?: string } | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /**
   * Smart auto-scroll: follows the streaming response while the user is at the
   * bottom, but never yanks the viewport when they scroll up to read older
   * content. `detached` surfaces a "Jump to latest" affordance.
   */
  const scroll = useSmartScroll<HTMLDivElement>({
    follow: streaming,
    contentKey: messages.length,
  })
  const scrollRef = scroll.ref
  const jumpToLatest = scroll.jumpToLatest
  const scrollDetached = scroll.detached
  const scrollToBottom = scroll.scrollToBottom
  const activeRef = useRef<number | null>(null)
  const stopRef = useRef<(() => void) | null>(null)
  /**
   * The stable id of the assistant message currently being streamed. Deltas are
   * appended exclusively to this message — never to a user message and never to
   * "the last message" without validating role/identity.
   */
  const streamingAssistantId = useRef<number | null>(null)
  /** Set true when the user pressed Stop, so an aborted stream isn't shown as a failure. */
  const userCancelledRef = useRef(false)
  /** When auto-creating a conversation to send into, skip the messages reload so
   *  optimistic messages are not wiped by the empty server response. */
  const skipNextMessagesLoad = useRef(false)
  // The effort level the user last chose, inherited by follow-up turns
  // (regenerate/continue) instead of silently dropping to the default.
  const lastEffortRef = useRef<string>('low')
  const lastVariantRef = useRef<string>('auto')
  activeRef.current = activeId

  // Load conversations, models, limits on mount.
  useEffect(() => {
    void (async () => {
      try {
        const [convs, modelList, lims] = await Promise.all([
          convApi.list(),
          metaApi.models(),
          metaApi.limits(),
        ])
        setConversations(convs)
        setModels(modelList)
        setLimits(lims)
        if (modelList.length > 0) setModel(modelList[0].full_id)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    })()
  }, [])

  // Load messages when switching conversations.
  useEffect(() => {
    // Load any pinned image saved in localStorage for this conversation (survives
    // refresh), else none.
    setLastUserImage(loadMediaForConv(activeId))
    if (activeId === null) {
      setMessages([])
      return
    }
    // Skip the reload when this activation was an auto-create-for-send so the
    // optimistic messages are preserved.
    if (skipNextMessagesLoad.current) {
      skipNextMessagesLoad.current = false
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const msgs = await convApi.messages(activeId)
        if (!cancelled) setMessages(msgs)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeId])

  // When a conversation is opened/switched (not streaming), anchor scrolled at the
  // bottom so the newest message is visible. Streaming follows handled by the hook.
  useEffect(() => {
    if (!streaming && activeId !== null) {
      scrollToBottom('auto')
      scroll.jumpToLatest()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId])

  const newConversation = async () => {
    try {
      const conv = await convApi.create()
      setConversations((p) => [conv, ...p])
      setActiveId(conv.id)
      setMessages([])
    } catch (e) {
      setError(errorMessage(e))
      toast.error(errorMessage(e))
    }
  }

  const sendMessage = async (content: string, level: string, autoVariant?: string, attachments?: PendingAttachment[]) => {
    lastEffortRef.current = level
    lastVariantRef.current = autoVariant ?? 'auto'
    const convId = activeRef.current
    // Image-only sends have no text: give the message a placeholder so the bubble
    // and the model's context aren't blank.
    const text = content.trim() || (attachments && attachments.length > 0 ? '[attachment]' : '')
    // Ensure we have a conversation.
    if (convId === null) {
      try {
        const conv = await convApi.create()
        setConversations((p) => [conv, ...p])
        // Prefetch the (empty) messages list so we can display it without a
        // reload clobbering the optimistic user/assistant messages below.
        let existing: Message[] = []
        try {
          existing = await convApi.messages(conv.id)
        } catch {
          /* ignore */
        }
        skipNextMessagesLoad.current = true
        setActiveId(conv.id)
        setMessages(existing as LocalMessage[])
        sendIn(conv.id, text, { thinking_level: level, auto_variant: autoVariant, attachments })
      } catch (e) {
        setError(errorMessage(e))
        toast.error(errorMessage(e))
      }
      return
    }
    sendIn(convId, text, { thinking_level: level, auto_variant: autoVariant, attachments })
  }
  const sendIn = (convId: number, content: string, opts?: { appendUser?: boolean; thinking_level?: string; auto_variant?: string; attachments?: PendingAttachment[] }) => {
    const appendUser = opts?.appendUser ?? true
    // Follow-up turns inherit the user's selected effort (never silently Medium).
    const thinkingLevel = opts?.thinking_level ?? lastEffortRef.current
    const autoVariant = opts?.auto_variant ?? lastVariantRef.current
    const attachments = opts?.attachments
    setError(null)
    setStreaming(true)
    userCancelledRef.current = false
    // Jump to the new user message immediately.
    scrollToBottom('auto')
    scroll.jumpToLatest()

    // Stable ids: the user message and the assistant placeholder are distinct.
    const userLocalId = -Date.now()
    const assistantLocalId = userLocalId - 1 // guarantee unique and != user id
    streamingAssistantId.current = assistantLocalId

    if (appendUser) {
      // Append the user message AND a separate assistant placeholder (role
      // "assistant") immediately. The assistant bubble is where every delta goes.
      const userImgs = (attachments ?? [])
        .filter((a) => a.mime.startsWith('image/'))
        .map((a) => a.dataUrl)
      if (userImgs.length > 0) {
        const first = attachments!.find((a) => a.mime.startsWith('image/'))!
        const img = { src: first.dataUrl, name: first.name, mime: first.mime }
        setLastUserImage(img)
        saveMediaForConv(convId, img) // persist to localStorage so it survives refresh
      }
      setMessages((prev) => [
        ...prev,
        { id: userLocalId, conversation_id: convId, role: 'user', content, created_at: now(), images: userImgs.length ? userImgs : undefined },
        {
          id: assistantLocalId,
          conversation_id: convId,
          role: 'assistant',
          content: '',
          streaming: true,
          pending: true,
          created_at: now(),
        },
      ])
    } else {
      // Regenerate: only create a fresh assistant bubble for a re-run. The user
      // message already exists and must not be duplicated or modified.
      setMessages((prev) => [
        ...prev,
        {
          id: assistantLocalId,
          conversation_id: convId,
          role: 'assistant',
          content: '',
          streaming: true,
          pending: true,
          created_at: now(),
        },
      ])
    }

    const cancelFn = streamChat(
      convId,
      model,
      content,
      (update) => {
        if (streamingAssistantId.current !== assistantLocalId) {
          return
        }
        if (update.type === 'delta') {
          // Content arrived — the thinking phase is over. Append exclusively to
          // the assistant placeholder. Never touch a user message.
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? {
                    ...m,
                    content: m.content + (update.text ?? ''),
                    thinkingActive: false,
                    streaming: true,
                    pending: false,
                  }
                : m,
            ),
          )
        } else if (update.type === 'thinking') {
          // Stream living reasoning/thinking into the assistant bubble.
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? {
                    ...m,
                    thinking: (m.thinking ?? '') + (update.text ?? ''),
                    thinkingActive: true,
                    streaming: true,
                    pending: false,
                  }
                : m,
            ),
          )
        } else if (update.type === 'activity' && update.activity) {
          // Model-generated "what am I doing" title for the live thinking.
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? { ...m, thinkingTitle: update.activity, streaming: true, pending: false }
                : m,
            ),
          )
        } else if (update.type === 'tool' && update.tool) {
          // Record a tool activity chip. Two lifecycle events come per tool:
          // `start` then `success`/`error`. We replace a matching `start` with
          // the completed state so each tool renders one chip.
          const tool = update.tool
          const isImageTool = tool.name === 'generate_image' || tool.name === 'image_edit'
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantLocalId) return m
              const activity = m.toolActivity ? [...m.toolActivity] : []
              const idx = activity.findIndex((t) => t.name === tool.name && t.status === 'start')
              if (idx !== -1 && tool.status !== 'start') {
                activity[idx] = tool
              } else if (tool.status === 'start') {
                activity.push(tool)
              }
              // Show "Generating image…" while an image tool is in flight.
              const imaging = isImageTool && tool.status === 'start'
              return { ...m, toolActivity: activity, imaging, streaming: true, pending: false }
            }),
          )
        } else if (update.type === 'image' && update.image) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? {
                    ...m,
                    outputImages: [...(m.outputImages ?? []), update.image!],
                    imaging: false,
                    streaming: true,
                    pending: false,
                  }
                : m,
            ),
          )
        } else if (update.type === 'reconnecting') {
          // A network blip mid-generation: keep the partial content and keep the
          // streaming state alive (non-terminal). If the connection truly dropped,
          // a terminal error follows and preserves the partial answer for Continue.
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? { ...m, streaming: true, pending: false, reconnectNotice: update.status }
                : m,
            ),
          )
        } else if (update.type === 'error') {
          // A terminal backend error (provider failure, insufficient credit, …).
          // Surface the backend's explanation instead of a generic failure.
          setStreaming(false)
          streamingAssistantId.current = null
          stopRef.current = null
          const msg = update.message || 'The assistant could not complete this response. Please try again.'
          setError(msg)
          toast.error(msg)
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? { ...m, streaming: false, pending: false, failed: true, errorMessage: msg }
                : m,
            ),
          )
        } else if (update.type === 'done') {
          setStreaming(false)
          streamingAssistantId.current = null
          stopRef.current = null
          const ok = update.status === undefined || update.status === 'success'
          if (!ok) {
            // The server reported a failed/cancelled generation. Never treat an
            // error/completion event as content; surface it in the assistant bubble.
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantLocalId
                  ? { ...m, streaming: false, pending: false, failed: true }
                  : m,
              ),
            )
            return
          }
          // Finalize the existing assistant message (drop the placeholder flag,
          // adopt the server message id if provided). Do NOT create a duplicate.
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? {
                    ...m,
                    id: update.message_id ?? assistantLocalId,
                    content: update.content ?? m.content,
                    role: 'assistant',
                    streaming: false,
                    pending: false,
                    thinkingActive: false,
                  }
                : m,
            ),
          )
          void refreshConversations()
        }
      },
      (err) => {
        setStreaming(false)
        streamingAssistantId.current = null
        stopRef.current = null
        // A deliberate user cancel is not an error — finalize the partial bubble.
        if (userCancelledRef.current) {
          userCancelledRef.current = false
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantLocalId
                ? { ...m, streaming: false, pending: false }
                : m,
            ),
          )
          return
        }
        const msg = errorMessage(err)
        setError(msg)
        toast.error(msg)
        // Mark the assistant bubble as failed so a useful error shows there and
        // the UI is never left stuck in a loading state.
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantLocalId
              ? { ...m, streaming: false, pending: false, failed: true }
              : m,
          ),
        )
      },
      { thinking_level: thinkingLevel, auto_variant: autoVariant, attachments },
    )

    // Stash the cancel function for the Stop button.
    stopRef.current = cancelFn
  }

  const stop = () => {
    userCancelledRef.current = true
    const pid = streamingAssistantId.current
    stopRef.current?.()
    stopRef.current = null
    // Immediately reset the UI so it's ready for the next question, without
    // waiting for the network abort to propagate. Finalize the partial bubble and
    // re-enable the composer right away.
    streamingAssistantId.current = null
    setStreaming(false)
    if (pid !== null) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === pid ? { ...m, streaming: false, pending: false, imaging: false } : m,
        ),
      )
    }
  }

  const refreshConversations = async () => {
    try {
      const convs = await convApi.list()
      setConversations(convs)
    } catch (e) {
      // A failed refetch after a completed turn is non-fatal, but surface it so
      // the list can be retried by the user.
      setError(errorMessage(e))
    }
  }

  const handleDeleted = async (id: number) => {
    if (streaming && activeRef.current === id) throw new Error('Stop generating before deleting this chat.')
    await convApi.remove(id)
    try { localStorage.removeItem(mediaKey(id)) } catch { /* storage unavailable */ }
    setConversations((p) => p.filter((c) => c.id !== id))
    if (activeRef.current === id) {
      setActiveId(null)
      setMessages([])
    }
  }

  const handleRenamed = async (id: number, title: string) => {
    await convApi.rename(id, title)
    setConversations((p) => p.map((c) => (c.id === id ? { ...c, title } : c)))
  }

  const regenerate = () => {
    if (streaming || activeId === null) return
    // Re-run the last user turn. A fresh assistant bubble is created for the new
    // response (appendUser:false), so the user message is NOT duplicated and the
    // previous assistant message is NOT overwritten.
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    if (!lastUser) return
    sendIn(activeId, lastUser.content, { appendUser: false })
  }

  const thinkMore = () => {
    if (streaming || activeId === null) return
    // Re-run the last turn asking the model to reason at a high effort. Same
    // rules as regenerate: a fresh assistant bubble, the user message is untouched.
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    if (!lastUser) return
    sendIn(activeId, lastUser.content, { appendUser: false, thinking_level: 'high' })
  }

  const editMessage = async (convId: number | string, messageId: number | string, newContent: string): Promise<boolean> => {
    try {
      const updated = await convApi.editMessage(Number(convId), Number(messageId), newContent)
      setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, content: updated.content } : m)))
      return true
    } catch (e) {
      toast.error(errorMessage(e))
      return false
    }
  }

  const showEmpty = activeId === null

  return (
    <div className="flex h-full overflow-hidden">
      <Sidebar
        open={sidebarOpen}
        onOpen={() => setSidebarOpen(true)}
        onClose={() => setSidebarOpen(false)}
        conversations={conversations}
        activeId={activeId}
        onSelect={(id) => setActiveId(typeof id === 'number' ? id : Number(id))}
        onNew={() => void newConversation()}
        onDeleted={(id) => handleDeleted(typeof id === 'number' ? id : Number(id))}
        onRenamed={(id, title) => handleRenamed(typeof id === 'number' ? id : Number(id), title)}
        onOpenSettings={() => setShowSettings(true)}
      />

      <main className="flex h-full min-w-0 flex-1 flex-col bg-surface-0">
        <header className="sticky top-0 z-20 flex min-h-14 shrink-0 items-center gap-2 border-b border-surface-2 bg-surface-0/90 px-3 py-2 pt-[max(var(--safe-top),0.5rem)] backdrop-blur-md sm:px-4">
          <button aria-label="Open sidebar" onClick={() => setSidebarOpen(true)} className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-ink-500 transition-colors hover:bg-surface-2 hover:text-ink-800 lg:hidden"><Menu size={19} /></button>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="hidden shrink-0 lg:block"><SingAIMark size={20} variant="idle" /></div>
            <span className="truncate text-sm font-semibold text-ink-900">{activeId ? conversations.find((conversation) => conversation.id === activeId)?.title ?? 'Conversation' : 'New chat'}</span>
          </div>
          <button type="button" aria-label={`Choose model: ${models.find((item) => item.full_id === model)?.display_name ?? (model ? model : 'Auto')}, ${headerEffort} effort`} title="Choose model and effort" onClick={() => window.dispatchEvent(new CustomEvent('sing:open-model-selector'))} className="inline-flex h-9 max-w-[42vw] shrink items-center gap-1.5 rounded-lg border border-surface-3 bg-surface-1 px-2.5 text-xs font-medium text-ink-700 transition-colors hover:bg-surface-2 hover:text-ink-900"><span className="truncate">{models.find((item) => item.full_id === model)?.display_name ?? (model ? model : 'Auto')} · {headerEffort[0].toUpperCase() + headerEffort.slice(1)}</span><ChevronDown size={13} className="shrink-0 text-ink-400" /></button>
        </header>

        <VerificationBanner />

        {error && (
          <div className="mx-auto mt-3 w-full max-w-3xl px-6">
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2 text-sm text-red-600 dark:text-red-400">
              {error}
              <button onClick={() => setError(null)} className="float-right font-medium">✕</button>
            </div>
          </div>
        )}

        <div className="relative flex-1">
          <div ref={scrollRef} onScroll={scroll.onScroll} className="absolute inset-0 overflow-y-auto">
            {showEmpty ? (
            <EmptyState onNew={() => void newConversation()} email={user?.email ?? ''} />
          ) : messages.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-ink-400">
              Start a conversation below.
            </div>
          ) : (
            <div ref={scroll.contentRef} className={`mx-auto flex max-w-3xl flex-col ${chatUi.compactMode ? 'gap-3' : 'gap-6'} px-4 py-6`}>
              {messages.some((m) => m.reconnectNotice) && (
                <div className="mb-1 flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700">
                  <span>{messages.find((m) => m.reconnectNotice)?.reconnectNotice}</span>
                  <button
                    onClick={() => setMessages((prev) => prev.map((m) => ({ ...m, reconnectNotice: undefined })))}
                    className="shrink-0 rounded px-1.5 text-[12px] font-medium hover:bg-amber-500/20"
                    aria-label="Dismiss connection notice"
                  >Dismiss</button>
                </div>
              )}
              {messages.map((m) => (
                <MessageBubble
                  key={m.id}
                  message={{ ...m, createdAt: m.created_at }}
                  streaming={m.streaming}
                  canRegenerate={m.role === 'assistant' && !streaming}
                  onRegenerate={regenerate}
                  onThinkMore={m.role === 'assistant' && !streaming ? thinkMore : undefined}
                  onEditMessage={editMessage}
                />
              ))}
            </div>
          )}
          </div>
          {scrollDetached && (
            <button
              onClick={jumpToLatest}
              title="Jump to latest"
              className="absolute bottom-4 left-1/2 z-20 -translate-x-1/2 inline-flex items-center gap-1.5 rounded-full border border-surface-3 bg-surface-1/95 px-3.5 py-1.5 text-[12px] font-medium text-ink-700 shadow-lg backdrop-blur transition-colors hover:bg-surface-2 hover:text-ink-900"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 5v14" />
                <path d="m19 12-7 7-7-7" />
              </svg>
              Jump to latest
            </button>
          )}
        </div>

        <Composer
          models={models}
          model={model}
          onModelChange={setModel}
          thinkingLevel={headerEffort}
          onThinkingLevelChange={setHeaderEffort}
          onCommand={(action) => {
            if (action.kind === 'newChat') void newConversation()
            else if (action.kind === 'mcp') toast.error('MCP server settings are available in the desktop workspace.')
            else toast.error('Compaction is unavailable in this legacy chat mode.')
          }}
          onSend={(c, t, v, a) => void sendMessage(c, t, v, a)}
          onStop={stop}
          streaming={streaming}
          limits={limits}
          reusableImage={lastUserImage ?? undefined}
        />

        {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}
      </main>
    </div>
  )
}

function now(): number {
  return Math.floor(Date.now() / 1000)
}

function EmptyState({ onNew, email }: { onNew: () => void; email: string }) {
  const firstName = email.split('@')[0] ?? ''
  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <div className="mb-5 flex items-center justify-center">
        <SingAIMark size={56} variant="idle" />
      </div>
      <h1 className="text-2xl font-semibold text-ink-900">Welcome{firstName ? `, ${firstName}` : ''}</h1>
      <p className="mt-2 max-w-md text-[0.95rem] text-ink-500">
        Sing AI — one assistant, many capabilities. Start a new conversation to begin.
      </p>
      <button
        onClick={onNew}
        className="mt-6 inline-flex items-center gap-2 rounded-xl bg-brand-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-brand-500"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" />
          <path d="M12 8v6" />
          <path d="M9 11h6" />
        </svg>
        Start new conversation
      </button>
    </div>
  )
}

// ---- Media persistence (localStorage) ----
// Stores the most recent image the user pinned for a conversation in the browser,
// so it survives a refresh (the "Reuse image" flow works after reload). Browser-
// only; quota is handled with try/catch. The user's server still never stores it.
interface ConvMedia {
  src: string
  name: string
  mime?: string
}

function mediaKey(id: number | null): string {
  return `singai:media:${id ?? 'none'}`
}

function saveMediaForConv(id: number | null, media: ConvMedia): void {
  try {
    // Keep it small: one image per conversation; drop if it would blow the quota.
    const v = JSON.stringify(media)
    if (v.length > 3_500_000) return
    localStorage.setItem(mediaKey(id), v)
  } catch {
    /* quota exceeded / private mode — ignore */
  }
}

function loadMediaForConv(id: number | null): ConvMedia | null {
  try {
    const raw = localStorage.getItem(mediaKey(id))
    if (!raw) return null
    const parsed = JSON.parse(raw) as ConvMedia
    return parsed && parsed.src ? parsed : null
  } catch {
    return null
  }
}
