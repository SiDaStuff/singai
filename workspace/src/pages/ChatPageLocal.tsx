import { useCallback, useEffect, useRef, useState } from 'react'
import { lazy, Suspense } from 'react'
import { Menu, AlertTriangle } from 'lucide-react'
import { metaApi, inferChat, convApi, transcribeAudio, feedbackApi, type LimitInfo, type ModelInfo, type ToolActivity, type AttachmentInput } from '../lib/api'
import { Composer, type PendingAttachment } from '../components/Composer'
import { MessageBubble } from '../components/MessageBubble'
import { Sidebar } from '../components/Sidebar'
import { UpdateBanner } from '../components/UpdateBanner'
import { registerBackHandler } from '../lib/androidBack'
import { SettingsModal } from '../components/SettingsModal'
import { MigrationModal } from '../components/MigrationModal'
import { ImageLightbox } from '../components/ImageLightbox'
import { SingAIMark } from '../components/SingAILogo'
import { MessageListSkeleton } from '../components/ChatSkeleton'
// Workspace extension (desktop only): project folder explorer + code viewer.
const WorkspaceExplorer = lazy(() => import('../components/WorkspaceExplorer').then((m) => ({ default: m.WorkspaceExplorer })))
import { initializeMcp, enableMcpToolBridge, mcpContextLines } from '../lib/mcpTools'
import { isDesktop, workspaceApi, type WorkspaceInfo } from '../lib/workspaceBridge'
// Project intelligence (desktop only): the AI's read-only project tools.
import {
  enableProjectToolBridge,
  disableProjectToolBridge,
  setProjectSettleListener,
  setProjectResultListener,
  setProject,
  projectContextLines,
} from '../lib/projectTools'
import { useAuth } from '../lib/auth'
import { useChatUi, getChatUi } from '../lib/chatUi'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'
import { errorMessage } from '../lib/mutation'
import { useSmartScroll } from '../lib/useSmartScroll'
import * as convStore from '../lib/storage/conversations'
import * as msgStore from '../lib/storage/messages'
import * as attStore from '../lib/storage/attachments'
import * as pqStore from '../lib/storage/pendingQuestions'
import * as summaryStore from '../lib/storage/summaries'
import * as docStore from '../lib/storage/documents'
import type { LocalDocument } from '../lib/storage/documents'
import { mimeForExtension } from '../lib/fileKinds'
import { newId, type LocalConversation, type LocalMessage, type LocalMessageAttachment } from '../lib/storage/interface'
import { saveMediaContext, selectMediaForTurn, storedToAttachment } from '../lib/mediaContext'
import { buildStickyAttachments } from '../lib/attachmentContext'
import { messageViewCache } from '../lib/chatViewCache'
import { saveTextFile } from '../lib/nativeSave'
import { enableLocalToolBridge, disableLocalToolBridge, type ExecutionContract } from '../lib/localTools'
// Desktop agent tools (Codex-style file editing + command execution).
import { beginAgentRun, enableAgentToolBridge, disableAgentToolBridge, setApprovalResolver, setAgentSettleListener, setAgentResultListener } from '../lib/agentTools'
import { EditReviewBar } from '../components/EditReviewBar'
import { HtmlPreviewModal } from '../components/HtmlPreviewModal'
import { SubagentDetailModal, type SubagentFeedEvent } from '../components/SubagentDetailModal'
import { createLatestThrottle, createCoalescedPersist } from '../lib/streaming'
import * as taskEngine from '../lib/taskEngine'
import * as taskPlanStore from '../lib/storage/taskPlans'
import type { TaskPlanRecord } from '../lib/storage/taskPlans'
import { WorkspacePanel } from '../components/WorkspacePanel'
import { DevStatsPanel, type TurnStats } from '../components/DevStatsPanel'
import { useDevMode } from '../lib/devMode'
import {
  groupTrace,
  emptyTrace,
  upsertActivity,
  settleAll,
  settleItem,
  collapseDuplicateFailures,
  toolNarrative,
  appendText,
  appendThinking,
  settleThinking,
  pushActivitySegment,
  settleActivitySegment,
  settleAllSegments,
  resetTextSegments,
  reconcileTextSegments,
  type ActivityKind,
  type ActivityGroup,
  type ActivityStatus,
  type ActivityTrace,
  type TurnSegment,
} from '../lib/activity'
import { buildContextForTurn, indicatorEstimate } from '../lib/contextManager'
import { compactConversation } from '../lib/compaction'
import { ContextIndicator, type ContextIndicatorData } from '../components/ContextIndicator'

/** Lifecycle kinds that are internal plumbing and never rendered in the transcript. */
const HIDDEN_ACTIVITY_KINDS = new Set(['context', 'request', 'saving', 'capability'])

/**
 * Cap on how many assistant messages have their generated images eagerly
 * base64-encoded on a cold load. Re-encoding a full-resolution image is
 * main-thread work, so a very large chat must not block the first paint. Older
 * images beyond this bound keep their media ids (still cached in the LRU list)
 * and are interpolated lazily; the newest N are always eager so the visible tail
 * of the conversation renders immediately.
 */
const MAX_EAGER_IMAGE_MESSAGES = 12

/**
 * A message in the local-first view: the persisted `LocalMessage` plus transient
 * UI state (streaming, thinking, tool activity, image previews).
 */
interface ViewMessage extends LocalMessage {
  pending?: boolean
  failed?: boolean
  /** A specific, user-facing failure reason (e.g. a provider error message). */
  errorMessage?: string
  streaming?: boolean
  thinking?: string
  thinkingActive?: boolean
  thinkingTitle?: string
  toolActivity?: ToolActivity[]
  /** Live per-subagent status keyed by delegate tool-call id (Phase 4D). */
  subagents?: Record<string, {
    role: string
    status: string
    message?: string
    retryable?: boolean
    output?: string
    feed?: SubagentFeedEvent[]
    thinking?: string
    content?: string
  }>
  /** Image data URLs the user attached (shown above their text). */
  images?: string[]
  /** Generated/edited image data URLs produced by image tools. */
  outputImages?: string[]
  /** The local media record id for each output image (parallel to outputImages). */
  outputMediaIds?: string[]
  /** Version/kind label for each output image (parallel), e.g. "Edited". */
  imageLabels?: { text: string; kind: 'generated' | 'edited' | 'upload' }[]
  /** True when the response hit the provider output-token limit (offer Continue). */
  outputTruncated?: boolean
  /** Why the response was truncated/interrupted: 'length' | 'incomplete' | 'thinking_only'. */
  incompleteReason?: 'length' | 'incomplete' | 'thinking_only'
  /** True when the turn finished normally but produced no user-facing content
   *  (a distinct recoverable terminal, not a blank success). */
  emptyResponse?: boolean
  /** An ask_user pause: the assistant asked the user a question and is waiting. */
  pendingQuestion?: {
    pendingId: string
    question: string
    options: string[]
    allowFreeText: boolean
    conversationId: string
  }
  imaging?: boolean
}

export function ChatPageLocal() {
  const { user } = useAuth()
  const chatUi = useChatUi()
  const toast = useToast()
  const confirm = useConfirm()
  const accountId = String(user?.id ?? 'guest')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [conversations, setConversations] = useState<LocalConversation[]>([])
  const [activeId, setActiveId] = useState<string | null>(() => {
    let startNew = false
    try { startNew = getChatUi().openNewChatOnStart } catch { startNew = false }
    if (startNew) return null
    try {
      const q = typeof window !== 'undefined' && window.location.hash.includes('?')
        ? new URLSearchParams(window.location.hash.split('?')[1])
        : null
      return q?.get('conv') || localStorage.getItem(`singai:localactive:${accountId}`) || null
    } catch {
      return null
    }
  })
  const [messages, setMessages] = useState<ViewMessage[]>([])
  // Mirror of `messages` for synchronous reads inside async turn callbacks.
  const messagesRef = useRef<ViewMessage[]>([])
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])
  const [models, setModels] = useState<ModelInfo[]>([])
  const [limits, setLimits] = useState<LimitInfo | null>(null)
  const [model, setModel] = useState('')
  const [draftPrompt, setDraftPrompt] = useState('')
  const [streaming, setStreaming] = useState(false)
  /** The conversation that owns the in-flight turn. Lets the composer show the
   *  correct state per chat: switching to another chat must not leave its input
   *  stuck in the generating state. */
  const [streamingConv, setStreamingConv] = useState<string | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [showMigration, setShowMigration] = useState(false)
  /** Workspace extension: the project explorer modal (desktop only). */
  const [showProject, setShowProject] = useState(false)
  /** Desktop only: folder chosen for a new chat before its first message is sent. */
  const [pendingProject, setPendingProject] = useState<WorkspaceInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The live task plan for the active conversation (re-read on change; undefined = none). */
  const [taskPlan, setTaskPlan] = useState<TaskPlanRecord | undefined>(undefined)
  const taskPlanRefresh = useRef<number>(0)
  /** Full-screen image lightbox state, when a viewer is open. */
  const [lightbox, setLightbox] = useState<{ images: string[]; index: number } | null>(null)
  /** An image the user chose to edit/use-as-reference; forwarded on the next send. */
  const pendingImageRef = useRef<{ name: string; mime: string; dataUrl: string } | null>(null)
  /** Latest context-usage estimate for the subtle indicator (Part 5). */
  const [contextInfo, setContextInfo] = useState<ContextIndicatorData | null>(null)
  /** Epoch ms of the most recent stream event for the live turn. A REF (not
   *  state) so a token burst never triggers a render; the timeline's own ticker
   *  reads it to decide whether the turn has gone silent. */
  const lastEventAtRef = useRef(0)
  const getLastEventAt = useCallback(() => lastEventAtRef.current, [])

  const activeRef = useRef<string | null>(null)
  activeRef.current = activeId
  const stopRef = useRef<(() => void) | null>(null)
  /** Conversation captured by the currently in-flight turn. Local-tool requests
   *  must stay bound to this chat even if the user switches chats mid-stream. */
  const turnConvRef = useRef<string | null>(null)
  const streamingAssistantId = useRef<string | null>(null)
  const userCancelledRef = useRef(false)
  // Unified live-activity trace for the current assistant turn (ephemeral UI state,
  // never persisted). Built from the same SSE events that drive the other systems.
  const activityTrace = useRef<ActivityTrace>(emptyTrace())
  const [activityGroups, setActivityGroups] = useState<ActivityGroup[]>([])
  /** The interleaved transcript for the live turn: answer text, reasoning phases,
   *  and tool steps in the order they happened. This is what renders inline in the
   *  conversation (Copilot-style), instead of a summary block above the answer. */
  const [turnSegments, setTurnSegments] = useState<TurnSegment[]>([])
  const turnSegmentsRef = useRef<TurnSegment[]>([])
  /** The assistant message id this turn's activity timeline belongs to. */
  const activityOwnerRef = useRef<string | null>(null)
  /** The id of the CURRENT reasoning phase's activity line. Cleared when the
   *  phase ends (answer text or a tool call), so a later reasoning phase gets a
   *  NEW "Thinking" line instead of overwriting the earlier one. */
  const thinkingPhaseRef = useRef<string | null>(null)
  /** Monotonic counter for reasoning-phase ids (unique per turn). */
  const thinkingPhaseSeq = useRef(0)
  /** Live messages of the conversation that is currently streaming. Switching
   *  away must not lose them: the persisted snapshot lags the stream, so we keep
   *  the in-memory list and restore it when the user comes back. */
  const liveMessagesRef = useRef<{ convId: string; messages: ViewMessage[] } | null>(null)
  /** Turn-scoped execution contract registered by `begin_task_execution` (if any). */
  const executionContractRef = useRef<ExecutionContract | null>(null)
  // The effort level the user last chose in the composer. Follow-up turns
  // (continue / regenerate / reconnect-resume / ask_user resume / edit-regen)
  // inherit it instead of silently dropping to the default — High effort must stay
  // High across a turn's whole lifecycle, not just its first request.
  const lastEffortRef = useRef<string>('low')
  /** Latest per-turn dev-stats (Developer mode panel). */
  const [devStats, setDevStats] = useState<TurnStats | null>(null)
  const devMode = useDevMode()
  /** Persistent documents for the active conversation (agent/subagent file workspace). */
  const [documents, setDocuments] = useState<LocalDocument[]>([])
  /** Document currently open in the sandboxed HTML preview popup. */
  const [previewingDoc, setPreviewingDoc] = useState<LocalDocument | null>(null)
  /** Subagent currently open in its detail popup (from a message's subagents map). */
  const [viewingSubagent, setViewingSubagent] = useState<{
    callId: string
    role: string
    status: string
    message?: string
    retryable?: boolean
    output?: string
    feed?: SubagentFeedEvent[]
    thinking?: string
    content?: string
  } | null>(null)
  /** Document currently being edited inline (name + live content draft). */
  const [editingDoc, setEditingDoc] = useState<{ name: string; content: string } | null>(null)
  /** Skeleton-loading flags for initial sidebar hydration and chat switches. */
  const [loadingConversations, setLoadingConversations] = useState(true)
  const [loadingMessages, setLoadingMessages] = useState(false)

  // Android hardware Back closes the topmost overlay instead of leaving the app.
  // Registered highest-priority overlay first so Back unwinds them in order.
  useEffect(() => {
    const closers: Array<[boolean, () => void]> = [
      [!!viewingSubagent, () => setViewingSubagent(null)],
      [!!previewingDoc, () => setPreviewingDoc(null)],
      [!!lightbox, () => setLightbox(null)],
      [!!editingDoc, () => setEditingDoc(null)],
      [showProject, () => setShowProject(false)],
      [showSettings, () => setShowSettings(false)],
    ]
    const open = closers.find(([isOpen]) => isOpen)
    if (!open) return
    return registerBackHandler(open[1])
  }, [viewingSubagent, previewingDoc, lightbox, editingDoc, showProject, showSettings])

  const refreshDocs = useCallback(async (convId: string | null) => {
    if (!convId) {
      setDocuments([])
      return
    }
    try {
      const docs = await docStore.listConversationDocuments(accountId, convId)
      if (activeRef.current === convId) setDocuments(docs)
    } catch {
      /* storage may be unavailable in private mode */
    }
  }, [accountId])

  /** Delete a persistent document from the active conversation. */
  const deleteDoc = useCallback(async (name: string) => {
    const cid = activeRef.current
    if (!cid) return
    await docStore.deleteDocument(accountId, name, cid)
    if (cid) await refreshDocs(cid)
    if (previewingDoc?.name === name) setPreviewingDoc(null)
    if (editingDoc?.name === name) setEditingDoc(null)
  }, [accountId, editingDoc, previewingDoc, refreshDocs])

  /** Save an inline-edited document's content back to the store, preserving name/kind. */
  const saveEditedDoc = useCallback(async () => {
    if (!editingDoc) return
    const cid = activeRef.current
    if (!cid) return
    const doc = await docStore.getDocument(accountId, editingDoc.name, cid)
    if (doc) {
      doc.content = editingDoc.content
      doc.updatedAt = Date.now()
      await docStore.putDocument(doc)
    }
    if (cid) await refreshDocs(cid)
    setEditingDoc(null)
  }, [accountId, editingDoc, refreshDocs])
  /** True if this turn actually called a task-engine/plan-advancing tool. Used as a
   *  reliable (model-independent) false-completion guard: a plan with outstanding
   *  work returned from a turn that touched NOTHING is a false completion. */
  const planToolsTouchedRef = useRef(false)
  /** Whether ANY task ACTUALLY advanced this turn — i.e. an `update_task` or
   *  `complete_task` SUCCESS event moved work forward (NOT `begin_task_execution`,
   *  which only declares scope). The execution-completion guard uses this to tell
   *  "the model really executed tasks" from "the model declared then just talked". */
  const tasksAdvancedRef = useRef(false)
  /** Outstanding remaining tasks from the last execution contract (for the UI). */
  const [incompleteExecution, setIncompleteExecution] = useState<{ remaining: { id: string; title: string; status: string }[] } | null>(null)
  /** An assistant turn that was STILL STREAMING when the page refreshed (persisted
   *  `generation.pending`). Set on mount reconcile so a "Continue" affordance can
   *  resume it in the same bubble after reconnect. */
  const [reconnectContinue, setReconnectContinue] = useState<{ assistantId: string; content: string } | null>(null)

  /** Update the activity trace and refresh its grouped view (imperative, turn-scoped). */
  /** Replace the live turn's segments (ref first so the stream never reads stale). */
  const applySegments = useCallback((fn: (s: TurnSegment[]) => TurnSegment[]) => {
    turnSegmentsRef.current = fn(turnSegmentsRef.current)
    setTurnSegments(turnSegmentsRef.current)
  }, [])
  const pushActivity = useCallback((a: Parameters<typeof upsertActivity>[1]) => {
    const t = upsertActivity(activityTrace.current, a)
    activityTrace.current = collapseDuplicateFailures(t)
    setActivityGroups(groupTrace(activityTrace.current))
    // Mirror real work into the interleaved transcript. Reasoning is owned by the
    // thinking handler (it carries the streamed text), and lifecycle plumbing is
    // never rendered, so both are skipped here.
    if (a.kind !== 'thinking' && !HIDDEN_ACTIVITY_KINDS.has(a.kind)) {
      applySegments((s) =>
        pushActivitySegment(s, {
          id: a.id,
          label: a.label,
          detail: a.detail,
          output: a.output,
          subagentCallId: a.subagentCallId,
          status: a.status ?? 'active',
          startedAt: a.startedAt,
        }),
      )
    }
  }, [applySegments])
  const settleActivity = useCallback((id: string, status: ActivityStatus) => {
    // No-op when the row is absent or already terminal: this is called on every
    // streamed token to close the "Continuing the work" stage, and re-rendering
    // the whole timeline per token would undo the streaming throttle.
    const existing = activityTrace.current.items.find((a) => a.id === id)
    if (!existing || (existing.status !== 'active' && existing.status !== 'queued')) return
    const t = settleItem(activityTrace.current, id, status)
    activityTrace.current = t
    setActivityGroups(groupTrace(t))
    applySegments((s) => settleActivitySegment(s, id, status))
  }, [applySegments])
  /** Mark every running activity terminal (done, cancelled, or failed). */
  const settleCurrentActivity = useCallback((status: ActivityStatus) => {
    const t = settleAll(activityTrace.current, status)
    activityTrace.current = t
    setActivityGroups(groupTrace(t))
    applySegments((s) => settleAllSegments(s, status))
  }, [applySegments])
  /** Per-turn flush of partial assistant content (Stop/cancel durability). */
  const turnFlushRef = useRef<(() => void) | null>(null)

  const lastMsgContentLen = messages[messages.length - 1]?.content?.length ?? 0
  const scroll = useSmartScroll<HTMLDivElement>({
    follow: streaming && streamingConv === activeId,
    contentKey: `${activeId ?? ''}:${messages.length}:${lastMsgContentLen}:${turnSegments.length}:${activityGroups.length}`,
  })
  const scrollRef = scroll.ref

  // Identify the currently streaming assistant message so deltas append only to it.
  const streamTargetRef = useRef<string | null>(null)

  // Local chat restoration must not wait for API metadata.
  useEffect(() => {
    let cancelled = false
    setLoadingConversations(true)
    void metaApi.models().then((modelList) => {
      if (cancelled) return
      setModels(modelList)
      if (modelList.length > 0) setModel(modelList[0].full_id)
    }).catch((e) => { if (!cancelled) setError(errorMessage(e)) })
    void metaApi.limits().then((lims) => {
      if (!cancelled) setLimits(lims)
    }).catch((e) => { if (!cancelled) setError(errorMessage(e)) })
    void (async () => {
      try {
        const convs = await convStore.listConversations(accountId)
        if (cancelled) return
        setConversations(convs)
        // Offer migration only when there are NO local conversations but the
        // server still holds some (a one-time move; never auto-deletes).
        if (convs.length === 0) {
          void convApi.list().then((serverConvs) => {
            if (!cancelled && serverConvs.length > 0) setShowMigration(true)
          }).catch(() => { /* server unreachable — skip migration offer */ })
        }
        // Home-page / deep-link handoff: `#/?conv=<id>` opens that conversation,
        // `#/?prompt=<text>` pre-fills the composer for a new chat. Consumed once,
        // then the query is cleared so a refresh doesn't re-trigger it.
        const q = window.location.hash.includes('?')
          ? new URLSearchParams(window.location.hash.split('?')[1])
          : null
        const deepConv = q?.get('conv')
        const deepPrompt = q?.get('prompt')
        if (deepConv && convs.some((c) => c.id === deepConv)) {
          setActiveId(deepConv)
        } else {
          // Restore last active conversation if present; clear if it no longer exists.
          const stored = localStorage.getItem(`singai:localactive:${accountId}`)
          if (stored && convs.some((c) => c.id === stored)) setActiveId(stored)
          else if (activeRef.current && !convs.some((c) => c.id === activeRef.current)) setActiveId(null)
        }
        if (deepPrompt) setDraftPrompt(deepPrompt)
        if (q) window.history.replaceState(null, '', '#/')
      } catch (e) {
        if (!cancelled) setError(errorMessage(e))
      } finally {
        if (!cancelled) setLoadingConversations(false)
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId])

  // Load messages when switching conversations.
  useEffect(() => {
    // Documents are PER CHAT: on any switch (or new chat) the workspace panel,
    // the open preview popup and the inline editor must all reset so a previous
    // conversation's documents never leak into the current view.
    setDocuments([])
    setPreviewingDoc(null)
    setEditingDoc(null)
    if (activeId === null) {
      setLoadingMessages(false)
      setMessages([])
      setDocuments([])
      scroll.jumpToLatest()
      return
    }
    localStorage.setItem(`singai:localactive:${accountId}`, activeId)
    void refreshDocs(activeId)
    scroll.jumpToLatest()
    // A turn that is STILL STREAMING in this session owns the live message list.
    // Reloading from IndexedDB would show a stale snapshot (persistence is
    // coalesced ~500ms) and drop the in-flight bubble, so keep the live state and
    // only refresh the document list. This is what makes switching away and back
    // mid-stream seamless instead of showing a "resume" banner.
    if (streamingAssistantId.current !== null && turnConvRef.current === activeId) {
      setLoadingMessages(false)
      // Restore the LIVE list captured while streaming (the persisted snapshot
      // lags by up to ~500ms and would drop the in-flight bubble).
      const cached = liveMessagesRef.current
      if (cached && cached.convId === activeId) {
        setMessages(cached.messages.map((m) =>
          String(m.id) === streamingAssistantId.current ? { ...m, streaming: true } : m,
        ))
      }
      return
    }
    // Fast path: this conversation's fully-loaded (hydrated) list is already in
    // memory from an earlier switch this session. Re-open it in O(1) — no
    // IndexedDB read, no image re-encode — so switching back to a large chat is
    // instant instead of re-hydrating every generated image on the main thread.
    const cachedView = messageViewCache.get(accountId, activeId)
    if (cachedView && cachedView.length > 0) {
      setLoadingMessages(false)
      setMessages(cachedView as ViewMessage[])
      scroll.jumpToLatest()
      return
    }
    let cancelled = false
    setLoadingMessages(true)
    void (async () => {
      try {
        const rows = await msgStore.listMessages(accountId, activeId)
        if (cancelled) return
        let view = rows.map((m) => {
          // Restore the persisted turn trace (reasoning + activity rows) so a
          // reload shows the full working narrative, not just the final answer.
          const t = m.trace
          if (!t) return { ...m }
          return {
            ...m,
            thinking: t.thinking,
            thinkingTitle: t.thinkingTitle,
            toolActivity: (t.activities ?? []).map((a) => ({
              id: a.id,
              name: a.label,
              status: (a.status === 'failed' ? 'error' : a.status === 'active' ? 'start' : 'success') as 'start' | 'success' | 'error',
              result: typeof a.output === 'string' ? a.output : undefined,
              display_result: a.detail,
            })),
          }
        })
        // Hydrate generated/edited images back into the visible message on load:
        // the raw data URLs aren't persisted in the message row (only the media
        // ids are), so reload them from the attachments store so images survive a
        // refresh without being re-sent. Bounded to the newest assistant messages
        // so a huge chat never blocks first paint; older ids stay in the list and
        // interpolate lazily.
        try {
          const assistantIdx: number[] = []
          view.forEach((m, i) => {
            if (m.role === 'assistant') assistantIdx.push(i)
          })
          // Only the last MAX_EAGER_IMAGE_MESSAGES assistant rows get eager images.
          const eager = new Set(assistantIdx.slice(-MAX_EAGER_IMAGE_MESSAGES))
          const hydrated = await Promise.all(
            view.map(async (m, i) => {
              const mediaIds = (m as { outputMediaIds?: string[] }).outputMediaIds
              if (m.role !== 'assistant' || !mediaIds || mediaIds.length === 0) return m
              if (!eager.has(i)) return m // keep ids; lazy display interpolates later
              const urls: string[] = []
              for (const mid of mediaIds) {
                const att = await attStore.getAttachment(accountId, mid)
                if (att) {
                  try {
                    urls.push(await attStore.blobToDataUrl(att))
                  } catch {
                    /* skip a missing/corrupt media record */
                  }
                }
              }
              return { ...m, outputImages: urls }
            }),
          )
          view = hydrated
        } catch {
          /* non-fatal: images restore best-effort */
        }
        // Restore any paused ask_user question for this conversation (survives
        // refresh / navigation): attach it to the last assistant message.
        const pending = await pqStore.listPendingQuestions(accountId)
        const fresh = pending.find((p) => p.conversationId === activeId && !p.answer)
        if (fresh) {
          const lastAssistant = [...view].reverse().find((m) => m.role === 'assistant')
          if (lastAssistant) {
            view = view.map((m) =>
              m.id === lastAssistant.id
                ? {
                    ...m,
                    pendingQuestion: {
                      pendingId: fresh.id,
                      question: fresh.question,
                      options: fresh.options,
                      allowFreeText: fresh.allowFreeText,
                      conversationId: activeId,
                    },
                  }
                : m,
            )
          }
        }
        // RECONNECT-CONTINUE reconcile: if the most recent assistant message has a
        // PERSISTED in-flight marker (its row was written with `generation.pending`
        // while a stream was still running, then the page refreshed), surface a
        // "Continue" affordance so the interrupted generation can be resumed in the
        // same bubble - matching the ask_user pause that already survives refresh.
        // Only when it has actual text to continue from; key on the persisted flag,
        // not retained JS refs (all turn refs are reset on mount / lost on unload).
        const lastAssistant = [...view].reverse().find((m) => m.role === 'assistant')
        const lastGen = (lastAssistant as { generation?: { pending?: boolean } } | undefined)?.generation
        // Derive purely from the currently-loaded view so this stays correct across
        // conversation switches with no stale-closure dependency on prior state.
        // Skip when the turn is an ask_user pause (that has its own restore path and
        // its own question card - the resume banner would double up).
        //
        // CRITICAL: a turn that is STILL STREAMING in this session is not an
        // interrupted turn. Switching chats mid-stream keeps the stream alive, so
        // the persisted `pending` marker is expected and must NOT be presented as
        // "your last response was still being written when this page refreshed".
        // Only a marker left behind by a real page reload qualifies.
        const liveTurnHere =
          streamingAssistantId.current !== null &&
          lastAssistant !== undefined &&
          String(lastAssistant.id) === streamingAssistantId.current
        if (
          !fresh &&
          !liveTurnHere &&
          lastAssistant &&
          lastGen?.pending === true &&
          (lastAssistant.content ?? '').trim() !== ''
        ) {
          setReconnectContinue({ assistantId: String(lastAssistant.id), content: lastAssistant.content })
        } else {
          setReconnectContinue(null)
        }
        // Cache the fully-loaded list so a switch away and back is O(1).
        messageViewCache.set(accountId, activeId, view)
        setMessages(view)
      } catch (e) {
        if (!cancelled) setError(errorMessage(e))
      } finally {
        if (!cancelled) setLoadingMessages(false)
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, accountId])

  // ---- LIVE context stats ------------------------------------------------
  // Recompute the context indicator as the conversation grows, edits, or compacts
  // — not just at send time. Debounced so streaming delta bursts (which setMessages
  // heavily) collapse into one recompute. Reads live IndexedDB history via the
  // same pure budgeting path the send uses; `sendIn` still sets an accurate value
  // at send time, this keeps it fresh afterward.
  useEffect(() => {
    if (activeId === null) {
      setContextInfo(null)
      return
    }
    const timer = setTimeout(async () => {
      const selectedModel = models.find((m) => m.full_id === model) ?? { full_id: model }
      try {
        const build = await buildContextForTurn(accountId, activeId, '', selectedModel, { keepRecentWindow: 14 })
        const est = indicatorEstimate(build)
        setContextInfo({
          used: est.used,
          capacity: est.capacity,
          reservedOutput: est.reservedOutput,
          unknown: est.capacity === 0,
          summarized: !!build.summary,
          approximate: !est.exact,
        })
      } catch {
        /* storage unavailable in private mode — leave the indicator as-is */
      }
    }, 350)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, activeId, accountId, model])

  // New chat: show the "Welcome, {name} / Start a new conversation" empty state.
  // We do NOT create a placeholder conversation: activeId is null, so the empty
  // state renders, and a conversation is created fresh only when the user actually
  // sends a message (sendMessage handles activeId===null).
  const newConversation = async () => {
    setActiveId(null)
    setPendingProject(null)
    setMessages([])
    setIncompleteExecution(null)
    setDocuments([])
    setPreviewingDoc(null)
    setEditingDoc(null)
    scroll.jumpToLatest()
  }

  // Per-chat project folder (desktop only): derived from the active conversation
  // (or pendingProject on a brand-new unsent chat). Switching chats automatically
  // re-scopes the Tauri backend + project tools to that chat's folder.
  const activeConv = conversations.find((c) => c.id === activeId)
  const activeProject: WorkspaceInfo | null = activeConv?.projectPath
    ? {
        path: activeConv.projectPath,
        name:
          activeConv.projectName ||
          activeConv.projectPath.split(/[\\/]/).filter(Boolean).pop() ||
          activeConv.projectPath,
      }
    : activeId === null
      ? pendingProject
      : null

  useEffect(() => {
    if (!isDesktop()) return
    let cancelled = false
    void (async () => {
      if (activeProject) {
        try {
          const ws = await workspaceApi.setWorkspace(activeProject.path)
          if (!cancelled) await setProject(ws)
        } catch {
          if (!cancelled) await setProject(null)
        }
      } else {
        await setProject(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeId, activeProject?.path])

  const applyProjectFolderToChat = useCallback(
    async (ws: WorkspaceInfo | null) => {
      const cid = activeRef.current
      if (cid) {
        await convStore.setProjectFolder(accountId, cid, ws)
        setConversations((prev) =>
          prev.map((c) =>
            c.id === cid
              ? { ...c, projectPath: ws?.path, projectName: ws?.name }
              : c,
          ),
        )
      } else {
        setPendingProject(ws)
      }
      await setProject(ws)
    },
    [accountId],
  )

  const handlePickProjectFolder = useCallback(async () => {
    try {
      const ws = await workspaceApi.openFolder()
      if (ws) await applyProjectFolderToChat(ws)
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }, [applyProjectFolderToChat, toast])

  const handleClearProjectFolder = useCallback(async () => {
    try {
      await applyProjectFolderToChat(null)
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }, [applyProjectFolderToChat, toast])

  const ensureConv = async (id: string) => {
    const existing = await convStore.getConversation(accountId, id)
    if (existing) return
    const now = Date.now()
    const proj = pendingProject
    if (proj) setPendingProject(null)
    await convStore.putConversation(accountId, {
      id,
      accountId,
      title: 'New conversation',
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      ...(proj ? { projectPath: proj.path, projectName: proj.name } : {}),
    })
  }

  const refreshList = async () => {
    setConversations(await convStore.listConversations(accountId))
  }

  /** Called after Settings → Clear local data wiped this account's IndexedDB
   *  stores. Resets the in-memory chat state so the sidebar and open message
   *  list clear INSTANTLY — previously they stayed until a page reload. */
  const handleLocalDataCleared = useCallback(async () => {
    try {
      localStorage.removeItem(`singai:localactive:${accountId}`)
    } catch {
      /* storage unavailable */
    }
    setConversations([])
    setActiveId(null)
    setMessages([])
    setDocuments([])
    setPreviewingDoc(null)
    setEditingDoc(null)
    setTaskPlan(undefined)
    setLightbox(null)
    messageViewCache.clear(accountId)
  }, [accountId])

  /** Re-read the live task plan for the active conversation from IndexedDB. */
  const refreshPlan = async (convId: string | null) => {
    if (!convId) {
      setTaskPlan(undefined)
      return
    }
    const p = await taskPlanStore.latestPlan(accountId, convId)
    if (activeRef.current === convId) setTaskPlan(p)
  }

  // Load the active conversation's task plan on switch; restore after refresh.
  useEffect(() => {
    void refreshPlan(activeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, activeId, taskPlanRefresh.current])

  const handleDeleted = async (id: string | number) => {
    const cid = String(id)
    // Delete every conversation-scoped local record.
    await convStore.deleteConversation(accountId, cid)
    await msgStore.deleteConversationMessages(accountId, cid)
    await attStore.deleteConversationAttachments(accountId, cid)
    await docStore.deleteConversationDocuments(accountId, cid)
    await taskPlanStore.deleteConversationTaskPlans(accountId, cid)
    await summaryStore.deleteSummary(accountId, cid)
    for (const pending of await pqStore.listPendingQuestions(accountId)) {
      if (pending.conversationId === cid) {
        await pqStore.deletePendingQuestion(accountId, pending.id)
      }
    }
    if (activeRef.current === cid) {
      setActiveId(null)
      setMessages([])
      setDocuments([])
      setTaskPlan(undefined)
      setPreviewingDoc(null)
      setEditingDoc(null)
    }
    await refreshList()
  }

  const handleRenamed = async (id: string | number, title: string) => {
    const cid = String(id)
    await convStore.updateTitle(accountId, cid, title)
    setConversations((p) => p.map((c) => (c.id === cid ? { ...c, title } : c)))
  }

  const handlePinned = async (id: string | number, pinned: boolean) => {
    await convStore.setPinned(accountId, String(id), pinned)
    setConversations((p) => p.map((c) => (c.id === String(id) ? { ...c, pinned } : c)))
  }

  const handleArchived = async (id: string | number, archived: boolean) => {
    await convStore.setArchived(accountId, String(id), archived)
    setConversations((p) => p.map((c) => (c.id === String(id) ? { ...c, archived } : c)))
  }

  // ----------------------------------------------------------------------
  // Sending a turn: save user message + media, build context, infer, stream.
  // ----------------------------------------------------------------------
  const lastVariantRef = useRef<string>('auto')

  const sendMessage = async (content: string, level: string, variant?: string, attachments?: PendingAttachment[]) => {
    const text = content.trim() || (attachments && attachments.length > 0 ? '[attachment]' : '')
    // If the user chose an image to edit / use-as-reference, forward it with this
    // turn so the media context targets it explicitly (no re-upload).
    const ref = pendingImageRef.current
    let combined = attachments
    if (ref) {
      const refAtt: PendingAttachment = { name: ref.name, mime: ref.mime, size: 0, dataUrl: ref.dataUrl }
      combined = combined ? [...combined, refAtt] : [refAtt]
      pendingImageRef.current = null
    }
    let convId = activeRef.current
    if (convId === null) {
      convId = newId()
      setActiveId(convId)
      await ensureConv(convId)
      // Show the new conversation in the sidebar IMMEDIATELY (titled from the
      // first message) instead of only after the turn completes. Otherwise a
      // user who switches chats mid-stream cannot navigate back to it.
      const head = text.trim().slice(0, 60) || 'New conversation'
      const c = await convStore.getConversation(accountId, convId)
      if (c) {
        if (!c.title || c.title === 'New conversation') c.title = head
        await convStore.putConversation(accountId, c)
      }
      await refreshList()
    }
    lastEffortRef.current = level
    if (variant) lastVariantRef.current = variant
    await sendIn(convId, text, { thinkingLevel: level, autoVariant: variant, attachments: combined })
  }

  // Persist whatever content was actively streaming when the user navigates away
  // / refreshes, so a mid-stream refresh does not lose the text already written
  // and the persisted `generation.pending` marker lets a reconnect offer Continue.
  // Best-effort: any IndexedDB write that commits before the tab unloads survives;
  // pagehide/beforeunload are the last chance to force a drain.
  useEffect(() => {
    const onHiding = () => {
      void turnFlushRef.current?.()
    }
    window.addEventListener('pagehide', onHiding)
    window.addEventListener('beforeunload', onHiding)
    return () => {
      window.removeEventListener('pagehide', onHiding)
      window.removeEventListener('beforeunload', onHiding)
    }
  }, [])

  const sendIn = async (
    convId: string,
    content: string,
    opts?: {
      appendUser?: boolean
      thinkingLevel?: string
      autoVariant?: string
      attachments?: PendingAttachment[]
      /** Continue an existing partial response: reuse ITS assistant message id and
       *  pre-seed the accumulated content so this turn EXTENDS the same bubble. */
      continuePartial?: { assistantId: string; priorContent: string }
    },
  ) => {
    if (streaming) return
    turnConvRef.current = convId
    // This turn will write to the conversation; drop any stale cached list so a
    // later switch-back reloads the real (newer) state instead of the snapshot.
    messageViewCache.invalidate(accountId, convId)
    enableLocalToolBridge(
      accountId,
      convId,
      () => {
        taskPlanRefresh.current += 1
      },
      (contract) => {
        if (streamTargetRef.current !== null) executionContractRef.current = contract
      },
    )
    // Project intelligence (desktop only): route project-tool requests through
    // the same local tool bridge so the model's calls execute against the
    // opened project. Registered per-turn alongside the local-data tools.
    if (isDesktop()) {
      // SSE owns row identity/status; bridge results enrich that SAME row rather
      // than fabricating a duplicate successful "Editing file" entry.
      beginAgentRun(accountId, convId)
      enableProjectToolBridge()
      enableAgentToolBridge()
      enableMcpToolBridge()
      setProjectSettleListener(null)
      setAgentSettleListener(null)
      const enrich = (toolId: string, args: Record<string, unknown>, result: Record<string, unknown>, toolCallId?: string) => {
        const expectedLabel = toolNarrative(toolId, args)
        const row =
          (toolCallId ? activityTrace.current.items.find((a) => a.id === `tool-${toolCallId}`) : undefined) ??
          [...activityTrace.current.items].reverse().find((a) => a.status === 'active' && a.id.startsWith('tool-') && a.label === expectedLabel) ??
          [...activityTrace.current.items].reverse().find((a) => a.status === 'active' && a.id.startsWith('tool-'))
        if (!row) return
        const value = (result.result && typeof result.result === 'object' ? result.result : result) as Record<string, unknown>
        const lines = Array.isArray(value.lines) ? value.lines as string[] : undefined
        const detail = typeof value.start_line === 'number'
          ? `Line ${value.start_line} · +${value.added ?? 0} −${value.removed ?? 0}`
          : lines ? `Lines 1–${lines.length} of ${value.total_lines ?? lines.length}${value.truncated ? ' (truncated)' : ''}` : row.detail
        const output = toolId === 'run_command'
          ? `$ ${String(args.command ?? '')}\nExit code: ${String(result.exit_code ?? 'not run')}\n\nSTDOUT\n${String(result.stdout ?? '')}\n\nSTDERR\n${String(result.stderr ?? result.error ?? '')}`
          : lines ? lines.map((line, i) => `${i + 1}: ${line}`).join('\n') : JSON.stringify(result, null, 2)
        pushActivity({ ...row, label: expectedLabel, detail, output, changeId: typeof result.change_id === 'string' ? result.change_id : undefined })
      }
      setAgentResultListener(({ tool_call_id, tool_id, args, result }) => enrich(tool_id, args, result, tool_call_id))
      setProjectResultListener((toolId, args, result, toolCallId) => enrich(toolId, args, result, toolCallId))
      // Install the approval resolver: a window.confirm fallback (a polished
      // modal can replace it later; confirm is reliable and blocking).
      setApprovalResolver(async ({ kind, title, detail }) =>
        window.confirm(
          `${kind === 'mcp' ? 'Allow MCP request' : kind === 'command' ? 'Run command' : 'Allow edit'}?\n\n${title}${detail ? `\n\n${detail}` : ''}`,
        ),
      )
    }
    scroll.jumpToLatest()
    const appendUser = opts?.appendUser ?? true
    // Follow-up turns inherit the user's selected effort (never silently Medium).
    const thinkingLevel = opts?.thinkingLevel ?? lastEffortRef.current
    const autoVariant = opts?.autoVariant ?? lastVariantRef.current
    const attachments = opts?.attachments
    const continuePartial = opts?.continuePartial

    setError(null)
    setStreaming(true)
    setStreamingConv(convId)
    userCancelledRef.current = false
    lastEventAtRef.current = Date.now()

    // Reset the per-turn activity trace.
    activityTrace.current = emptyTrace()
    setActivityGroups([])
    const initialSegments = appendText([], continuePartial?.priorContent ?? '')
    turnSegmentsRef.current = initialSegments
    setTurnSegments(initialSegments)
    thinkingPhaseRef.current = null
    thinkingPhaseSeq.current = 0
    // Reset any previous execution contract result from a prior turn.
    executionContractRef.current = null
    planToolsTouchedRef.current = false
    tasksAdvancedRef.current = false
    setIncompleteExecution(null)

    // Stable ids: user message + assistant message are distinct.
    const userMsgId = newId()
    // Continuation reuses the prior partial assistant message's id/row so the
    // appended text lands in the same bubble and the same IndexedDB message.
    const assistantId = continuePartial?.assistantId ?? newId()
    streamingAssistantId.current = assistantId
    activityOwnerRef.current = assistantId
    streamTargetRef.current = assistantId

    // Content-free latency instrumentation (dev-only; no monitoring framework, no
    // prompts/contents/credentials logged). Captures submit→first-event→delta
    // timing, SSE tool counts, flush duration, and whether finalization ran more
    // than once, correlated by a turn-scoped id. Declared early (before context
    // prep) so it can timestamp submit→context-prep too.
    const turnId = assistantId
    const trace = import.meta.env.DEV
      ? {
          submitMs: performance.now(),
          contextEndMs: 0,
          firstEventMs: 0,
          firstDeltaMs: 0,
          toolEvents: 0,
          flushMs: 0,
          finalizeRuns: 0,
          finishReason: '',
          reasoningTokens: undefined as number | undefined,
          outputLen: 0,
          finalStatus: '',
        }
      : null

    const userImgs = (attachments ?? [])
      .filter((a) => a.mime.startsWith('image/'))
      .map((a) => a.dataUrl)
    const userImageIds: string[] = []
    /** Metadata for every file on this message (rendered above the text and kept
     *  in the conversation's sticky context). */
    const userFiles: LocalMessageAttachment[] = []

    if (appendUser) {
      const userMsg: LocalMessage = {
        id: userMsgId,
        accountId,
        conversationId: convId,
        role: 'user',
        content,
        createdAt: Date.now(),
      }
      // Persist the user message + its uploaded media locally BEFORE inference.
      await msgStore.putMessage(accountId, userMsg)
      if (attachments) {
        for (const a of attachments) {
          // EVERY uploaded file is stored (not just images) so it stays in the
          // conversation's context on later turns without a re-upload.
          const mid = await saveMediaContext(accountId, convId, userMsgId, {
            blob: dataUrlToBlob(a.dataUrl, a.mime),
            name: a.name,
            mime: a.mime,
            source: 'upload',
          })
          if (a.mime.startsWith('image/')) userImageIds.push(mid)
          userFiles.push({ name: a.name, mime: a.mime, size: a.size, mediaId: mid })
        }
        if (userFiles.length > 0) {
          await msgStore.putMessage(accountId, { ...userMsg, attachments: userFiles })
        }
      }
      setMessages((prev) => {
        const next = [
          ...prev,
          {
            ...userMsg,
            images: userImgs.length ? userImgs : undefined,
            attachments: userFiles.length ? userFiles : undefined,
          },
          { ...blankAssistant(assistantId, convId), pending: true, streaming: true },
        ]
        liveMessagesRef.current = { convId, messages: next }
        return next
      })
    } else {
      // Regenerate or continuation: only an assistant bubble (no new user message).
      // For continuation, EXTEND the existing partial message in place (same id),
      // re-seeding its content and clearing the truncated state, so the turn
      // appears to continue the same answer rather than spawn a duplicate bubble.
      if (continuePartial) {
        setMessages((prev) => {
          const exists = prev.some((m) => String(m.id) === continuePartial.assistantId)
          if (!exists) {
            return [
              ...prev,
              {
                ...blankAssistant(assistantId, convId),
                content: continuePartial.priorContent,
                pending: true,
                streaming: true,
              },
            ]
          }
          return prev.map((m) =>
            String(m.id) === continuePartial.assistantId
              ? {
                  ...m,
                  content: continuePartial.priorContent,
                  streaming: true,
                  pending: true,
                  thinkingActive: false,
                  outputTruncated: false,
                  incompleteReason: undefined,
                }
              : m,
          )
        })
      } else {
        // Regenerate: a fresh assistant bubble.
        setMessages((prev) => [
          ...prev,
          { ...blankAssistant(assistantId, convId), pending: true, streaming: true },
        ])
      }
    }

    // Sticky file context: this message's files PLUS every file uploaded earlier
    // in this conversation stay available to the model — no re-upload. Images are
    // additionally selected by the media-context heuristic (edit targets).
    let forwardedAttachments: AttachmentInput[] = await buildStickyAttachments(
      accountId,
      convId,
      attachments ?? [],
    )
    if (!attachments || attachments.filter((a) => a.mime.startsWith('image/')).length === 0) {
      const sel = await selectMediaForTurn(accountId, convId, content, [])
      if (sel.media.length > 0) {
        const seen = new Set(forwardedAttachments.map((a) => `${a.name}\u0000${a.size}`))
        for (const m of sel.media) {
          const asAtt = await storedToAttachment(m)
          const k = `${asAtt.name}\u0000${asAtt.size}`
          if (seen.has(k)) continue
          seen.add(k)
          forwardedAttachments.push(asAtt)
        }
      }
    }

    // Build context from local messages with model-aware budgeting (Parts 1—3).
    // (Streamlined UI: context prep is real work but NOT displayed as a stage —
    // no "Preparing context" line; it completes in well under a second.)
    const selectedModel = models.find((m) => m.full_id === model) ?? { full_id: model }
    // The current turn's text is appended to the context exactly once, as
    // `currentMessage`. When this turn does NOT append a new user message
    // (regenerate / think-more / continue), the same text is already stored as the
    // last user message — so exclude that row, otherwise the model receives the
    // message twice and appears to answer a duplicated prompt.
    let excludeId: string | undefined = appendUser ? userMsgId : undefined
    if (!appendUser) {
      const stored = await msgStore.listMessages(accountId, convId)
      const lastUser = [...stored].reverse().find((m) => m.role === 'user')
      if (lastUser && lastUser.content.trim() === content.trim()) excludeId = lastUser.id
    }
    const build = await buildContextForTurn(accountId, convId, content, selectedModel, {
      keepRecentWindow: 14,
      excludeMessageId: excludeId,
    })
    const context = build.context.map((c) => ({ role: c.role, content: c.content }))
    // Project intelligence (desktop): when a project is open, give the model its
    // name/root/stack and the read-only tool roster as a context line so
    // it can investigate with the tools instead of guessing.
    if (isDesktop()) {
      await initializeMcp()
      const mcp = mcpContextLines()
      if (mcp) context.unshift(mcp)
      const proj = projectContextLines()
      if (proj) context.unshift(proj)
    }
    if (trace) trace.contextEndMs = performance.now()
    // Surface the approximate usage in the subtle indicator.
    const est = indicatorEstimate(build)
    setContextInfo({
      used: est.used,
      capacity: est.capacity,
      reservedOutput: est.reservedOutput,
      unknown: est.capacity === 0,
      summarized: !!build.summary,
      approximate: !est.exact,
    })
    // Auto-compaction (configurable + non-blocking): if we're over the compact
    // threshold and the model window is known, summarize an older range so future
    // turns fit. Bounded; original messages are never deleted.
    if (build.needsCompaction && est.capacity > 0) {
      void (async () => {
        const total = (await msgStore.listMessages(accountId, convId)).length
        const toIndex = Math.max(build.coveredRange?.end ?? 0, total - 15)
        await compactConversation(accountId, convId, model, {
          fromIndex: build.coveredRange ? build.coveredRange.end + 1 : 0,
          toIndex,
          thinkingLevel,
        }).then((r) => {
          if (r.ok) {
            setContextInfo((prev) => (prev ? { ...prev, summarized: true } : prev))
          }
        })
      })()
    }

    const priorContent = continuePartial?.priorContent ?? ''
    let assistantContent = priorContent
    let thinkingChars = 0
    let turnPassCount = 0
    let hasTurnImage = (forwardedAttachments ?? []).some((a) => a.mime.startsWith('image/'))

    // ---- Streaming optimizations -----------------------------------------
    // Coalesce React UI updates (—°ˆ50—100ms) and IndexedDB persistence (—°ˆ500ms,
    // single in-flight, order-preserving) so a burst of deltas doesn't do a full
    // render + write per token. `assistantContent` (a `let` in this scope) is the
    // single source of truth; the throttled UI run reads the LATEST value, and
    // the coalesced writer only ever persists the newest snapshot.
    // Dev-only, content-free counters (never logs contents).
    let deltas = 0
    let uiUpdates = 0
    let persistWrites = 0
    let persistMsTotal = 0

    // Build the persisted turn trace (reasoning + activity rows) so a reload can
    // show the full working narrative, not just the final answer. Bounded so a
    // long turn never bloats the stored row.
    const buildTrace = (): import('../lib/storage/interface').LocalMessage['trace'] => {
      const liveMsg = messagesRef.current.find((m) => m.id === assistantId)
      const thinking = (liveMsg?.thinking ?? '').slice(0, 20000)
      const thinkingTitle = liveMsg?.thinkingTitle
      const activities = activityTrace.current.items
        .filter((a) => a.kind !== 'request')
        .slice(0, 200)
        .map((a) => ({
          id: a.id,
          kind: a.kind,
          label: a.label,
          detail: a.detail,
          status: a.status,
          // Bound tool output so a huge result never bloats the row.
          output: typeof a.output === 'string' ? a.output.slice(0, 4000) : undefined,
          startedAt: a.startedAt,
          endedAt: a.endedAt,
        }))
      if (!thinking && !thinkingTitle && activities.length === 0) return undefined
      return { thinking: thinking || undefined, thinkingTitle, activities }
    }

    const persist = createCoalescedPersist(
      async (snapshot) => {
        const t0 = performance.now()
        await msgStore.putMessage(accountId, {
          id: assistantId,
          accountId,
          conversationId: convId,
          role: 'assistant',
          content: snapshot,
          createdAt: Date.now(),
          // Persist an in-flight marker with every streaming write so a refresh
          // mid-stream can detect the interrupted turn and offer Continue.
          generation: { pending: true },
        })
        if (import.meta.env.DEV) {
          persistMsTotal += performance.now() - t0
          persistWrites += 1
        }
      },
      500,
    )
    const uiThrottle = createLatestThrottle(64)
    const patchAssistant = (m: ViewMessage): ViewMessage =>
      m.id === assistantId
        ? { ...m, content: assistantContent, streaming: true, pending: false, thinkingActive: false }
        : m
    const applyAssistantUI = () => {
      if (uiUpdates < Infinity && import.meta.env.DEV) uiUpdates += 1
      // The cached list is the AUTHORITATIVE view of this turn while it streams:
      // it keeps updating even after the user switches to another chat, so coming
      // back shows the live answer instead of a stale snapshot. React state is only
      // touched while this conversation is the one on screen (otherwise `prev`
      // belongs to a different chat and patching it would corrupt that view).
      const cached = liveMessagesRef.current
      if (cached && cached.convId === convId) {
        liveMessagesRef.current = { convId, messages: cached.messages.map(patchAssistant) }
      }
      if (activeRef.current !== convId) return
      setMessages((prev) => {
        const next = prev.map(patchAssistant)
        liveMessagesRef.current = { convId, messages: next }
        return next
      })
    }

    /** Persist the CURRENT content immediately and flush queued writes (drain). */
    const flushAssistantNow = async () => {
      const t0 = trace ? performance.now() : 0
      try {
        await persist.flush(assistantContent)
      } catch (error) {
        toast.error(`Could not save the response locally: ${errorMessage(error)}`)
      }
      if (trace) {
        trace.flushMs += performance.now() - t0
        trace.finalizeRuns += 1
      }
    }
    // Expose the per-turn flush to `stop()` so partial content survives a user
    // Stop even without the error callback firing.
    turnFlushRef.current = flushAssistantNow

    // Sending the request to the model. Streamlined UI: no visible "Sending
    // request" stage — the first real event (thinking/tool/answer) is the signal
    // the user sees. Keep a trace entry for lifecycle bookkeeping (settled on
    // first event) but push it invisibly: it's filtered from the timeline render.
    activityTrace.current = upsertActivity(activityTrace.current, { id: 'req', kind: 'request', label: 'Sending request', status: 'active', startedAt: Date.now() })
    setActivityGroups(groupTrace(activityTrace.current))
    // The provider-response phase ends once the first event (thinking/delta/tool)
    // arrives — handled inline in the event callback below.

    const settleStageRows = () => {
      for (const item of activityTrace.current.items) {
        if ((item.kind === 'progress' || item.kind === 'review') && (item.status === 'active' || item.status === 'queued')) {
          settleActivity(item.id, 'completed')
        }
      }
    }

    // Assign a stable id to every attachment forwarded this turn so the model can
    // name a specific file in view_attachment and in the image/edit tools.
    forwardedAttachments = forwardedAttachments.map((a, i) => ({
      ...a,
      id: a.id && a.id.trim() ? a.id : `att-${i + 1}`,
    }))

    const cancelFn = inferChat(
      convId,
      model,
      content,
      context,
      (u) => {
        if (streamTargetRef.current !== assistantId) return
        if (trace && trace.firstEventMs === 0) trace.firstEventMs = performance.now() - trace.submitMs
        // First provider response completes the "sending request" phase.
        if (activityTrace.current.items.some((a) => a.id === 'req' && a.status === 'active')) {
          settleActivity('req', 'completed')
        }
        if (u.type === 'model') {
          // Auto mode resolved a concrete model. The resolved model is NEVER shown
          // in the frontend (it would leak the internal model/provider identity);
          // the backend records the choice in its own logs. Acknowledge and drop.
          return
        }
        if (u.type === 'heartbeat') {
          // Keep-alive only: do not reset `lastEventAtRef` so silence detection still
          // surfaces the live Working… spinner during long provider passes.
          return
        }
        lastEventAtRef.current = Date.now()
        if (u.type === 'answer_reset') {
          // A reset supersedes this request's output, never the saved answer
          // that a continuation is extending.
          assistantContent = priorContent
          applySegments((s) => continuePartial
            ? [...appendText([], priorContent), ...s.filter((segment) => segment.kind !== 'text')]
            : resetTextSegments(s))
          persist.schedule(assistantContent)
          uiThrottle.schedule(applyAssistantUI)
          return
        }
        if (u.type === 'delta') {
          if (trace && trace.firstDeltaMs === 0) trace.firstDeltaMs = performance.now() - trace.submitMs
          // Answer text is streaming: settle the current reasoning phase and end
          // it, so a later reasoning phase starts a fresh "Thinking" line.
          if (thinkingPhaseRef.current) {
            const phase = thinkingPhaseRef.current
            settleActivity(phase, 'completed')
            applySegments((s) => settleThinking(s, phase, 'completed'))
            thinkingPhaseRef.current = null
          }
          // Real output resumed: the "Continuing the work" / review stage is over.
          settleStageRows()
          const rawDelta = (u.text ?? '').replace(/<[｜|]DSML[｜|][\s\S]*$/g, '')
          assistantContent += rawDelta
          applySegments((s) => appendText(s, rawDelta))
          if (import.meta.env.DEV) deltas += 1
          // Streamlined UI: the streamed text itself IS the progress; no separate
          // "Generating your answer · N chars" line (reads as noise).
          // Persist coalesced (~500ms, latest-wins) and update UI coalesced
          // (~64ms) — never a full write + render per token.
          persist.schedule(assistantContent)
          uiThrottle.schedule(applyAssistantUI)
        } else if (u.type === 'thinking') {
          // Visible reasoning: the "Thinking" line is live (never leak the text).
          // Each reasoning PHASE gets its own line, so a second thinking phase
          // after a tool call appears as a new "Thinking" entry instead of
          // overwriting the first one (Copilot-style narrative).
          thinkingChars += (u.text ?? '').length
          // Reasoning resumed: the "Continuing the work" / review stage is over.
          settleStageRows()
          if (!thinkingPhaseRef.current) {
            thinkingPhaseRef.current = `thinking-${++thinkingPhaseSeq.current}`
            pushActivity({
              id: thinkingPhaseRef.current,
              kind: 'thinking',
              label: 'Thinking',
              status: 'active',
              startedAt: Date.now(),
              text: u.text ?? '',
            })
          } else {
            // Accumulate this phase's reasoning so the row can show what the model
            // is thinking about and expand to the full streamed text.
            const id = thinkingPhaseRef.current
            const prev = activityTrace.current.items.find((a) => a.id === id)
            pushActivity({
              id,
              kind: 'thinking',
              label: 'Thinking',
              status: 'active',
              text: (prev?.text ?? '') + (u.text ?? ''),
            })
          }
          applySegments((s) =>
            appendThinking(s, thinkingPhaseRef.current!, u.text ?? '', Date.now()),
          )
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, thinking: (m.thinking ?? '') + (u.text ?? ''), thinkingActive: true, streaming: true, pending: false }
                : m,
            ),
          )
        } else if (u.type === 'activity' && u.activity) {
          // A model-visible phase label. It updates the CURRENT reasoning line's
          // detail when one is live; it never creates a duplicate "Thinking" row.
          if (thinkingPhaseRef.current) {
            pushActivity({
              id: thinkingPhaseRef.current,
              kind: 'thinking',
              label: 'Thinking',
              detail: u.activity,
              status: 'active',
            })
          }
          // ULTRA's verification/review stages are real extra work on the answer.
          // Surface them as their own timeline stage (a static label, never a
          // reprint of the answer) so the multi-stage pipeline is visible.
          if (u.activity === 'Verifying the answer' || u.activity === 'Reviewing the answer') {
            settleStageRows()
            pushActivity({
              id: `review-${++thinkingPhaseSeq.current}`,
              kind: 'review',
              label: u.activity,
              status: 'active',
              startedAt: Date.now(),
            })
          } else if (u.activity === 'Continuing the work') {
            // The backend is starting another internal pass (it nudged the model
            // to finish or continue). Show it as a new latest progress row so the
            // animated spinner is always on the latest line at the bottom.
            settleStageRows()
            pushActivity({
              id: `progress-${++thinkingPhaseSeq.current}`,
              kind: 'progress',
              label: 'Continuing the work',
              status: 'active',
              startedAt: Date.now(),
            })
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, thinkingTitle: u.activity!, streaming: true, pending: false } : m,
            ),
          )
        } else if (u.type === 'tool' && u.tool) {
          const tool = u.tool
          settleStageRows()
          // A tool call ends the current reasoning phase: the next reasoning
          // (if any) is a NEW "Thinking" line, not a continuation of this one.
          if (thinkingPhaseRef.current) {
            const phase = thinkingPhaseRef.current
            settleActivity(phase, 'completed')
            applySegments((s) => settleThinking(s, phase, 'completed'))
            thinkingPhaseRef.current = null
          }
          if (trace) trace.toolEvents += 1
          // Capability activation is backend plumbing, not user-facing tool work.
          // Do not render it as a tool-activity chip (the activated tools surface
          // on their own when the model uses them).
          if (tool.name === 'activate_capabilities') {
            // Capability activation (backend plumbing surfaced as a stage).
            pushActivity({ id: 'capability', kind: 'capability', label: 'Activating capabilities', status: tool.status === 'start' ? 'active' : 'completed', startedAt: Date.now() })
            // Keep the streaming indicator alive (the turn is still going).
            setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, streaming: true, pending: false } : m)))
            return
          }
          const isImageTool = tool.name === 'generate_image' || tool.name === 'image_edit' || tool.name === 'generate_image_variation'
          if (tool.subagent) {
            // Subagent work belongs in the same narrative as tools. Keep one
            // stable line per call so retries and parallel agents remain legible.
            const sub = tool.subagent!
            const isTerminal = sub.status === 'completed' || sub.status === 'failed' || sub.status === 'timed_out'
            pushActivity({
              id: `subagent-${sub.call_id}`,
              kind: 'subagent',
              label: sub.role || 'Agent task',
              detail: sub.message,
              subagentCallId: sub.call_id,
                output: sub.output,
              status: sub.status === 'cancelled' ? 'cancelled' : sub.status === 'queued' ? 'queued' : isTerminal ? (sub.status === 'completed' ? 'completed' : 'failed') : 'active',
              startedAt: Date.now(),
            })
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      subagents: {
                        ...(m.subagents ?? {}),
                        [tool.subagent!.call_id]: {
                          role: tool.subagent!.role,
                          status: tool.subagent!.status,
                          message: tool.subagent!.message ?? (m.subagents?.[tool.subagent!.call_id]?.message),
                          retryable: tool.subagent!.retryable,
                          output: tool.subagent!.output ?? m.subagents?.[tool.subagent!.call_id]?.output,
                          feed: [
                            ...(m.subagents?.[tool.subagent!.call_id]?.feed ?? []),
                            ...(sub.delta ? [{ type: 'delta' as const, text: sub.delta, at: Date.now() }] : []),
                            ...(sub.thinking ? [{ type: 'thinking' as const, text: sub.thinking, at: Date.now() }] : []),
                            ...(sub.tool_call ? [{ type: 'tool' as const, tool: sub.tool_call, at: Date.now() }] : []),
                          ],
                          thinking: (m.subagents?.[tool.subagent!.call_id]?.thinking ?? '') + (sub.thinking ?? ''),
                          content: (m.subagents?.[tool.subagent!.call_id]?.content ?? '') + (sub.delta ?? ''),
                        },
                      },
                      streaming: true,
                      pending: false,
                    }
                  : m,
              ),
            )
            return
          }
          // General tool: represent it in the unified activity timeline (named). Local-data
          // tools run in the browser (via the local-tool bridge) → distinct "local" kind.
          const toolLabel = toolNarrative(tool.name, tool.args)
          const docTools = ['create_document', 'read_document', 'edit_document', 'create_artifact', 'read_artifact', 'edit_artifact', 'list_artifact_sections', 'view_artifact_section', 'edit_artifact_section']
          const localDataTools = ['personal_memory', 'conversation_search', 'historical_message_retrieval', 'create_task_plan', 'get_task_plan', 'update_task', 'complete_task', 'revise_task_plan', 'cancel_task_plan', 'begin_task_execution', ...docTools]
          const kind = localDataTools.includes(tool.name) ? 'local' : 'tool'
          // A document tool ran → refresh the persistent-document list for this chat.
          if (docTools.includes(tool.name) && convId) void refreshDocs(convId)
          // Track whether the turn actually advanced/declared the task engine, so the
          // false-completion guard can tell "work was done" from "only promised".
          if (['update_task', 'complete_task', 'begin_task_execution', 'create_task_plan', 'revise_task_plan', 'cancel_task_plan'].includes(tool.name)) {
            planToolsTouchedRef.current = true
          }
          if (['update_task', 'complete_task'].includes(tool.name) && tool.status === 'success') {
            executionContractRef.current ??= { id: `exec-tool-${tool.id}`, planId: '' }
          }
          // A successful begin_task_execution tool event declares an execution
          // contract for the current conversation. Register it here (not only via the
          // bridge round-trip) so the mid-execution guard reliably sees the declaration.
          if (tool.name === 'begin_task_execution' && tool.status === 'success' && convId) {
            executionContractRef.current = executionContractRef.current ?? { id: `exec-tool-${tool.id}`, planId: '' }
          }
          const rawOut = tool.display_result || tool.result
          let parsedOutput: string | undefined
          if (tool.status !== 'start' && rawOut) {
            try {
              const parsed = JSON.parse(rawOut) as Record<string, unknown>
              parsedOutput = tool.name === 'run_command'
                ? `$ ${String(tool.args?.command ?? '')}\nExit code: ${String(parsed.exit_code ?? 'not run')}\n\nSTDOUT\n${String(parsed.stdout ?? '')}\n\nSTDERR\n${String(parsed.stderr ?? parsed.error ?? '')}`
                : JSON.stringify(parsed, null, 2)
            } catch {
              parsedOutput = rawOut
            }
          }
          pushActivity({
            id: `tool-${tool.id}`,
            kind,
            label: toolLabel,
            // Surface failures/timeouts with their reason so an unlogged or stalled
            // tool is visible rather than a silent active entry.
            detail: tool.status === 'error'
              ? (rawOut ? toolErrorDetail(tool.name, rawOut) : 'failed')
              : undefined,
            output: parsedOutput,
            status: tool.status === 'start' ? 'active' : tool.status === 'error' ? 'failed' : 'completed',
            startedAt: Date.now(),
          })
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantId) return m
              const activity = m.toolActivity ? [...m.toolActivity] : []
              const idx = activity.findIndex((t) => t.name === tool.name && t.status === 'start')
              if (idx !== -1 && tool.status !== 'start') activity[idx] = tool
              else if (tool.status === 'start') activity.push(tool)
              return { ...m, toolActivity: activity, imaging: isImageTool && tool.status === 'start', streaming: true, pending: false }
            }),
          )
        } else if (u.type === 'image' && u.image) {
          // A generated/edited image arrived. Show it now; persist it locally with
          // the correct source + parent (the current working image of this branch).
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantId) return m
              const outputImages = [...(m.outputImages ?? []), u.image!]
              // The media id for this image is appended once saved below.
              void (async () => {
                const kind: 'generated' | 'edited' = hasTurnImage ? 'edited' : 'generated'
                const parent = await currentWorkingId(accountId, convId)
                const dataUrl = u.image!
                const mime = dataUrl.startsWith('data:') ? dataUrl.split(';')[0].slice(5) : 'image/png'
                const blob = dataUrlToBlob(dataUrl, mime)
                const mediaId = await saveMediaContext(accountId, convId, assistantId, {
                  blob,
                  name: `${kind}-${Date.now()}.png`,
                  mime,
                  source: kind,
                  parentMediaId: parent,
                  opPrompt: content,
                })
                hasTurnImage = true // subsequent edits/iterations target this new image
                setMessages((p2) =>
                  p2.map((m2) =>
                    m2.id === assistantId
                      ? { ...m2, outputMediaIds: [...(m2.outputMediaIds ?? []), mediaId], imageLabels: buildLabels(outputImages.length) }
                      : m2,
                  ),
                )
              })()
              return {
                ...m,
                outputImages,
                imageLabels: buildLabels(outputImages.length),
                imaging: false,
                streaming: true,
                pending: false,
              }
            }),
          )
        } else if (u.type === 'ask_user' && u.askUser) {
          // The assistant asked the user a genuine question. Show it and persist a
          // PendingQuestion so it survives refresh; do NOT guess an answer.
          const q = u.askUser
          // If a task plan is active and a task is in progress, pause it: set the
          // current task (and plan) to `waiting_user` and remember which task to
          // resume. Restored on refresh; returned to `in_progress` on answer.
          void (async () => {
            let planId: string | undefined
            let taskId: string | undefined
            try {
              const plan = await taskPlanStore.latestPlan(accountId, convId)
              if (plan && ['draft', 'active'].includes(plan.status)) {
                const target =
                  plan.tasks.find((t) => t.status === 'in_progress') ??
                  plan.tasks.find((t) => t.status === 'ready')
                if (target) {
                  const upd = await taskEngine.updateTask(accountId, plan.id, target.id, 'waiting_user')
                  if (upd.ok) {
                    planId = upd.plan!.id
                    taskId = target.id
                    setTaskPlan(upd.plan)
                  }
                }
              }
            } catch {
              /* non-fatal: the question still works without a task association */
            }
            await pqStore.putPendingQuestion({
              id: q.pending_id,
              accountId,
              conversationId: convId,
              question: q.question,
              options: q.options,
              allowFreeText: q.allow_free_text,
              createdAt: Date.now(),
              model,
              planId,
              taskId,
            })
          })()
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    pendingQuestion: {
                      pendingId: q.pending_id,
                      question: q.question,
                      options: q.options,
                      allowFreeText: q.allow_free_text,
                      conversationId: convId,
                    },
                    content: m.content || 'I need your answer to continue.',
                    streaming: false,
                    pending: false,
                    thinkingActive: false,
                  }
                : m,
            ),
          )
        } else if (u.type === 'reconnecting') {
          // A network blip mid-generation: keep the turn streaming and let the
          // existing reconnect-continue banner explain the state. If the
          // connection truly dropped, the terminal error that follows preserves
          // the partial answer for Continue.
          setReconnectContinue((prev) => prev)
        } else if (u.type === 'error') {
          // A terminal backend error (provider failure, insufficient credit, …).
          // Surface the backend's explanation instead of a generic failure, and
          // settle the turn so no spinner is left running.
          setStreaming(false)
          setStreamingConv(null)
          turnConvRef.current = null
          streamingAssistantId.current = null
          streamTargetRef.current = null
          stopRef.current = null
          uiThrottle.stop()
          turnFlushRef.current = null
          settleCurrentActivity('failed')
          settleActivity('req', 'failed')
          const msg = u.message || 'The assistant could not complete this response. Please try again.'
          setError(msg)
          toast.error(msg)
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, streaming: false, pending: false, failed: true, errorMessage: msg }
                : m,
            ),
          )
          return
        } else if (u.type === 'done') {
          setStreaming(false)
          setStreamingConv(null)
          turnConvRef.current = null
          streamingAssistantId.current = null
          streamTargetRef.current = null
          // After any turn, reflect a plan the agent created/updated (live panel).
          void refreshPlan(convId)
          // A "paused" status means ask_user: the generation is suspended, not
          // failed and not finished. Keep the pendingQuestion on the message.
          if (u.status === 'paused') {
            // Show the ask-user pause as a terminal "asking you" activity (no stale
            // spinners; this is a legitimate wait-for-user, not a failure).
            settleCurrentActivity('completed')
            pushActivity({ id: 'ask', kind: 'tool', label: 'Asking you', status: 'completed' })
            uiThrottle.stop()
            turnFlushRef.current = null
            void flushAssistantNow()
            // The paused (ask_user) turn is not "still streaming" — clear the
            // persisted in-flight marker so a refresh resumes via the pending
            // question (pbStore), not the reconnect banner.
            void (async () => {
              try {
                const cur = await msgStore.getMessage(accountId, assistantId)
                await msgStore.putMessage(accountId, {
                  id: assistantId,
                  accountId,
                  conversationId: convId,
                  role: 'assistant',
                  content: cur?.content ?? assistantContent,
                  createdAt: Date.now(),
                  generation: { pending: false, truncated: false },
                })
              } catch {
                /* best-effort */
              }
            })()
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, streaming: false, pending: false, thinkingActive: false }
                  : m,
              ),
            )
            return
          }
          stopRef.current = null
          const ok = u.status === undefined || u.status === 'success'
          // An explicit empty completion: the turn finished normally but produced
          // no user-facing text AND no tool/subagent work. Only show the
          // "finished without generating a response" recoverable state when the turn
          // genuinely did nothing — a turn that RAN task/tool/subagent work (e.g.
          // "test creating tasks" → plan created) is real progress even if the final
          // pass wrote no text, and must never be mislabeled as empty.
          const ranToolWork =
            planToolsTouchedRef.current ||
            activityTrace.current.items.some(
              (a) => a.status !== 'failed' && ['tool', 'local', 'subagent', 'capability'].includes(a.kind),
            )
          // A turn that reasoned but produced no answer is NOT "empty": the model
          // thought and then stopped or was cut off. Offer Continue instead of
          // claiming it "finished without generating a response".
          if (u.status === 'thinking_only') {
            settleCurrentActivity('completed')
            void (async () => {
              try {
                await msgStore.putMessage(accountId, {
                  id: assistantId,
                  accountId,
                  conversationId: convId,
                  role: 'assistant',
                  content: assistantContent,
                  createdAt: Date.now(),
                  generation: { pending: false, truncated: true, incompleteReason: 'thinking_only' },
                })
              } catch {
                /* best-effort */
              }
            })()
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      streaming: false,
                      pending: false,
                      thinkingActive: false,
                      outputTruncated: true,
                      incompleteReason: 'thinking_only',
                    }
                  : m,
              ),
            )
            return
          }
          if (u.status === 'empty' || (ok && (u.content ?? '').trim().length === 0 && assistantContent.trim().length === 0 && !ranToolWork)) {
            settleCurrentActivity('completed')
            uiThrottle.stop()
            turnFlushRef.current = null
            void (async () => {
              try {
                await flushAssistantNow()
                await msgStore.putMessage(accountId, {
                  id: assistantId,
                  accountId,
                  conversationId: convId,
                  role: 'assistant',
                  content: assistantContent,
                  createdAt: Date.now(),
                  generation: { pending: false, truncated: !!continuePartial, incompleteReason: continuePartial ? 'incomplete' : undefined },
                })
              } catch (error) {
                toast.error(`Could not save the response locally: ${errorMessage(error)}`)
              }
            })()
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      streaming: false,
                      pending: false,
                      thinkingActive: false,
                      emptyResponse: assistantContent.trim().length === 0,
                      outputTruncated: !!continuePartial,
                      incompleteReason: continuePartial ? 'incomplete' : undefined,
                      errorMessage: u.reason,
                    }
                  : m,
              ),
            )
            return
          }
          if (!ok) {
            if (u.status === 'cancelled') {
              settleCurrentActivity('cancelled')
              settleActivity('req', 'cancelled')
              void (async () => {
                try {
                  await msgStore.putMessage(accountId, {
                    id: assistantId,
                    accountId,
                    conversationId: convId,
                    role: 'assistant',
                    content: assistantContent,
                    createdAt: Date.now(),
                    generation: { pending: false, truncated: false },
                  })
                } catch {
                  /* best-effort */
                }
              })()
              setMessages((prev) => prev.map((m) =>
                m.id === assistantId
                  ? { ...m, streaming: false, pending: false }
                  : m,
              ))
              return
            }
            // A genuine failure terminal: mark running activities failed (no stale spinners).
            settleCurrentActivity('failed')
            settleActivity('req', 'failed')
            void (async () => {
              try {
                await msgStore.putMessage(accountId, {
                  id: assistantId,
                  accountId,
                  conversationId: convId,
                  role: 'assistant',
                  content: assistantContent,
                  createdAt: Date.now(),
                  generation: { pending: false, truncated: false },
                })
              } catch {
                /* best-effort */
              }
            })()
            setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, streaming: false, pending: false, failed: true } : m)))
            return
          }
          // `done.content` contains only this inference request's output.
          const finalContent = u.content === undefined ? assistantContent : priorContent + u.content
          assistantContent = finalContent
          // The backend's answer is the LAST pass that wrote text, so the live
          // transcript may hold a superseded restatement. Reconcile it to the final
          // answer: drop restated text, keep distinct narration, end with the answer.
          applySegments((s) => reconcileTextSegments(s, finalContent))
          // The exact text delivered/persisted. May be upgraded below to a
          // synthesized terminal summary when a tool-work turn produced no text.
          let deliveredText = finalContent
          // Compatibility: a provider may stop writing mid-sentence while still
          // reporting a clean `stop`. If the delivered answer looks CUT (trailing
          // clause / no terminal punctuation), treat it as incomplete so the
          // "answer was interrupted — incomplete" banner + Continue appear instead
          // of silently ending. Computed here so both the final persisted generation
          // flags AND the UI message can share it (avoids a write-ordering race).
          const interruptedReason =
            u.finish_reason === 'incomplete'
              ? 'incomplete'
              : u.finish_reason === 'length'
                ? 'length'
                : looksInterrupted(finalContent)
                  ? 'incomplete'
                  : undefined
          if (trace) {
            trace.finalStatus = String(u.status ?? 'success')
            trace.finishReason = String(u.finish_reason ?? 'stop')
            trace.reasoningTokens = u.reasoning_tokens
            trace.outputLen = finalContent.length
          }
          // The answer is done; everything else settles to completed.
          settleActivity('thinking', 'completed')
          settleCurrentActivity('completed') // any remaining active tool/req → done
          // Streamlined UI: no "Saving your response" stage — persistence is
          // instant from the user's point of view and the answer is already on
          // screen. (The save still happens; it just isn't announced.)
          // Stop the throttler; the final UI update below is the canonical end state.
          uiThrottle.stop()
          turnFlushRef.current = null
          void (async () => {
            const now = Date.now()
            // NEVER SILENTLY END: if the turn did real tool/subagent work but produced
            // no user-visible text, synthesize an honest terminal summary from the
            // plan state so the user never gets an empty bubble with no explanation.
            deliveredText = finalContent
            const planNowForSummary = ranToolWork
              ? (executionContractRef.current?.planId
                  ? await taskPlanStore.getTaskPlan(accountId, executionContractRef.current!.planId)
                  : undefined) ?? (await taskPlanStore.latestPlan(accountId, convId))
              : undefined
            if (deliveredText.trim().length === 0 && ranToolWork && planNowForSummary) {
              const completed = planNowForSummary.tasks.filter((t) => t.status === 'completed').length
              const total = planNowForSummary.tasks.length
              const remaining = planNowForSummary.tasks.filter((t) =>
                ['ready', 'in_progress', 'queued'].includes(t.status),
              ).length
              const blocked = planNowForSummary.tasks.filter((t) => t.status === 'blocked' || t.status === 'failed').length
              const waiting = planNowForSummary.tasks.filter((t) => t.status === 'waiting_user').length
              if (remaining === 0 && blocked === 0 && waiting === 0) {
                deliveredText = total > 0 ? `All tasks complete — ${completed} of ${total} done.` : 'Done.'
              } else {
                deliveredText = `Work in progress — ${completed} of ${total} tasks done${remaining > 0 ? `, ${remaining} remaining` : ''}${blocked > 0 ? `, ${blocked} blocked` : ''}${waiting > 0 ? `, ${waiting} waiting on you` : ''}.`
                setIncompleteExecution({
                  remaining: planNowForSummary.tasks
                    .filter((t) => ['ready', 'in_progress', 'queued'].includes(t.status))
                    .map((t) => ({ id: t.id, title: t.title, status: t.status })),
                })
              }
              assistantContent = deliveredText
              // The synthesized terminal summary IS the answer now, so the
              // transcript must end with it (the live text was empty).
              applySegments((s) => reconcileTextSegments(s, deliveredText))
            }
            // Flush the EXACT final content (coalesced, single in-flight). Skip a
            // redundant write when the newest snapshot already equals it.
            // flushAssistantNow records its own flush duration/call in the trace.
            await flushAssistantNow()
            const lastPersisted = persist.lastPersisted
            if (lastPersisted !== deliveredText) {
              const t1 = performance.now()
              await persist.flush(deliveredText).catch((error) => {
                toast.error(`Could not save the response locally: ${errorMessage(error)}`)
              })
              if (trace) trace.flushMs += performance.now() - t1
            }
            // Persist the terminal generation flags (pending:false + truncation)
            // AFTER the final content flush, so the LAST write for this row is the
            // finished turn — a refresh then reconciles it as FINISHED (or truncated
            // Continue-able), never as still-streaming. This ordering (post-flush)
            // prevents the streaming `pending:true` write from winning a race.
            try {
              await msgStore.putMessage(accountId, {
                id: assistantId,
                accountId,
                conversationId: convId,
                role: 'assistant',
                content: deliveredText,
                createdAt: Date.now(),
                generation: {
                  pending: false,
                  truncated: interruptedReason != null,
                  incompleteReason: interruptedReason,
                },
                // Persist the full working narrative (reasoning + tool/subagent rows)
                // so a reload shows how the answer was produced, not just the answer.
                trace: buildTrace(),
              })
            } catch {
              /* best-effort: the streaming writes already persisted the content */
            }
            // Update local conversation title/metadata.
            const head = content.trim().slice(0, 60) || 'New conversation'
            const c = await convStore.getConversation(accountId, convId)
            if (c) {
              if (!c.title || c.title === 'New conversation') c.title = head
              c.updatedAt = now
              await convStore.putConversation(accountId, c)
            }
            await refreshList()
            // (Streamlined UI: the "Saving response" stage was removed — nothing to
            // settle; persistence is silent.)
            // An execution can make progress and still stop with actionable work.
            // Keep Continue available until its actual scope is complete or paused.
            const outstandingWork = !['completed', 'cancelled'].includes(u.status ?? '')
            const contract = executionContractRef.current
            if (outstandingWork && ok) {
              const planNow = contract
                ? (await taskPlanStore.getTaskPlan(accountId, contract.planId)) ??
                  (contract.planId ? undefined : await taskPlanStore.latestPlan(accountId, convId))
                : await taskPlanStore.latestPlan(accountId, convId)
              if (planNow) {
                const remaining = (contract?.requestedTaskIds && contract.requestedTaskIds.length > 0
                  ? planNow.tasks.filter((t) => contract!.requestedTaskIds!.includes(t.id))
                  : planNow.tasks
                )
                  .filter((t) => ['ready', 'in_progress', 'queued', 'reviewing'].includes(t.status))
                  .map((t) => ({ id: t.id, title: t.title, status: t.status }))
                const stopNotTruncated =
                  u.finish_reason !== 'length' && u.finish_reason !== 'incomplete'
                const declaredExecution = contract != null
                const stillActionable = remaining.length > 0
                if (ok && stopNotTruncated && declaredExecution && stillActionable) {
                  setIncompleteExecution({ remaining })
                }
              }
            }
            if (import.meta.env.DEV && trace && deltas > 0) {
              // Content-free latency trace for this turn (never logs contents).
              // eslint-disable-next-line no-console
              console.log(
                `[sing-ai] turn=${turnId.slice(0, 8)} submit=${Math.round(trace.submitMs)} ` +
                  `ctx=${Math.round(trace.contextEndMs - trace.submitMs)}ms firstEvent=${Math.round(trace.firstEventMs)}ms ` +
                  `firstDelta=${Math.round(trace.firstDeltaMs)}ms deltas=${deltas} ui=${uiUpdates} tools=${trace.toolEvents} ` +
                  `status=${trace.finalStatus} reason=${trace.finishReason} reasoningTok=${trace.reasoningTokens ?? '?'} outLen=${trace.outputLen} ` +
                  `writes=${persistWrites}(${Math.round(persistMsTotal)}ms) flush=${Math.round(trace.flushMs)}ms ` +
                  `finalize=${trace.finalizeRuns}x${trace.finalizeRuns > 1 ? ' (re-finalized)' : ''}`,
              )
            }
            // If the terminal text was upgraded to a synthesized summary (empty
            // tool-work turn), push that into the visible message so the bubble is
            // never silently blank.
            if (deliveredText.trim() !== '') {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId && (m.content ?? '').trim() === ''
                    ? { ...m, content: deliveredText }
                    : m,
                ),
              )
            }
          })()
          // A provider may stop writing mid-sentence while reporting a clean `stop`.
          // If the delivered answer looks CUT (trailing colon / no terminal
          // punctuation), treat it as incomplete so the "answer was interrupted —
          // incomplete" banner + Continue appear instead of silently ending.
          // (`interruptedReason` was computed above so the final persisted row and
          //  this UI message stay consistent.)
          if (devMode && trace) {
            // Content-free dev-stats for the Developer-mode panel (never contents).
            setDevStats({
              totalMs: performance.now() - trace.submitMs,
              firstEventMs: trace.firstEventMs,
              firstDeltaMs: trace.firstDeltaMs,
              deltas: deltas,
              outputChars: finalContent.length,
              thinkingChars,
              toolEvents: trace.toolEvents,
              passes: turnPassCount || Math.max(1, Math.min(5, Math.ceil(trace.toolEvents / 3))),
              finishReason: trace.finishReason,
              reasoningTokens: trace.reasoningTokens,
              looksInterrupted: interruptedReason != null,
              declaredExecution: executionContractRef.current != null,
              flushMs: trace.flushMs,
            })
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    content: finalContent,
                    streaming: false,
                    pending: false,
                    thinkingActive: false,
                    // Length-limit or an interrupted/unexpected-EOF stream is an
                    // INCOMPLETE response — do NOT present it as a finished answer.
                    // Offer Continue and keep the partial recoverable.
                    outputTruncated: interruptedReason != null,
                    incompleteReason: interruptedReason,
                  }
                : m,
            ),
          )
        }
      },
      (err) => {
        setStreaming(false)
        setStreamingConv(null)
        turnConvRef.current = null
        streamingAssistantId.current = null
        streamTargetRef.current = null
        stopRef.current = null
        // Persist whatever partial content streamed so an interrupted response
        // (error/cancel) remains recoverable before marking the turn failed.
        // When a user Stop already flushed partial content (stop() nulls
        // turnFlushRef), do not double-finalize; drop the now-stale ref only.
        uiThrottle.stop()
        const alreadyFinalized = turnFlushRef.current === null
        turnFlushRef.current = null
        if (!alreadyFinalized) {
          void flushAssistantNow()
          // Clear the persisted in-flight marker: the turn has ended (partial text
          // or not), so a refresh must NOT keep offering "Continue streaming".
          void (async () => {
            try {
              await msgStore.putMessage(accountId, {
                id: assistantId,
                accountId,
                conversationId: convId,
                role: 'assistant',
                content: assistantContent,
                createdAt: Date.now(),
                generation: { pending: false, truncated: false },
                trace: buildTrace(),
              })
            } catch {
              /* best-effort */
            }
          })()
        }
        if (userCancelledRef.current) {
          userCancelledRef.current = false
          // User deliberately stopped → cancel, never failed/truncated.
          settleCurrentActivity('cancelled')
          settleActivity('req', 'cancelled')
          setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, streaming: false, pending: false } : m)))
          return
        }
        // A genuine stream error → clear all actives to failed (no stale spinners).
        settleCurrentActivity('failed')
        settleActivity('req', 'failed')
        const msg = errorMessage(err)
        setError(msg)
        toast.error(msg)
        setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, streaming: false, pending: false, failed: true } : m)))
      },
      { thinking_level: thinkingLevel, auto_variant: autoVariant, attachments: forwardedAttachments },
    )

    stopRef.current = cancelFn
    scroll.jumpToLatest()
  }

  const answeringRef = useRef<string | null>(null)

  /** Resume a paused `ask_user` generation with the user's answer (exactly once). */
  const handleAskUserAnswer = async (
    pendingId: string,
    conversationId: string,
    answerText: string,
  ) => {
    const answer = answerText.trim()
    if (!answer) return
    // Idempotency: prevent the same pending question from being answered twice
    // (double-submit / double-resume).
    if (answeringRef.current === pendingId) return
    answeringRef.current = pendingId
    try {
      // Read the pending question first (may carry the task/plan to resume).
      const pendingBefore = await pqStore.getPendingQuestion(accountId, pendingId)
      // Persist the answer as a normal user message (appears exactly once, and the
      // context manager includes it when we resume). Remove the pending question.
      await msgStore.putMessage(accountId, {
        id: `ans-${pendingId}`,
        accountId,
        conversationId,
        role: 'user',
        content: answer,
        createdAt: Date.now(),
      })
      await pqStore.deletePendingQuestion(accountId, pendingId)
      // If the question had paused a task, resume it to `in_progress` (exactly
      // once, guarded by answeringRef). Never restart a cancelled plan or re-open
      // a completed task; only a waiting_user/hard-stopped task transitions back.
      if (pendingBefore?.planId && pendingBefore?.taskId) {
        try {
          const plan = await taskPlanStore.getTaskPlan(accountId, pendingBefore.planId)
          const task = plan?.tasks.find((t) => t.id === pendingBefore.taskId)
          if (plan && task && (task.status === 'waiting_user' || task.status === 'queued')) {
            const upd = await taskEngine.updateTask(accountId, plan.id, task.id, 'in_progress')
            if (upd.ok) setTaskPlan(upd.plan)
          }
        } catch {
          /* non-fatal: not a task paused on this question */
        }
      }
      // Resume the original task with the existing context (now including the
      // answer). Clear the pending flag on the assistant message.
      setMessages((prev) =>
        prev.map((m) =>
          m.id === `ask-${pendingId}` || String((m as { pendingQuestion?: { pendingId: string } }).pendingQuestion?.pendingId ?? '') === pendingId
            ? { ...m, pendingQuestion: undefined }
            : m,
        ),
      )
      await sendIn(conversationId, 'Proceed with the original task using the user—„¢s answer above.', { appendUser: false })
    } finally {
      answeringRef.current = null
    }
  }

  const stop = () => {
    turnConvRef.current = null
    userCancelledRef.current = true
    const pid = streamingAssistantId.current
    stopRef.current?.()
    stopRef.current = null
    streamingAssistantId.current = null
    setStreaming(false)
    setStreamingConv(null)
    // User chose to stop → settle the activity timeline to cancelled (never failed).
    settleCurrentActivity('cancelled')
    settleActivity('req', 'cancelled')
    // Persist whatever partial content streamed so a stopped turn is recoverable.
    turnFlushRef.current?.()
    turnFlushRef.current = null
    if (pid) {
      setMessages((prev) => prev.map((m) => (m.id === pid ? { ...m, streaming: false, pending: false, imaging: false } : m)))
    }
  }

  /** Cancelling a plan: confirm, halt any in-flight generation, then cancel. The
   *  engine keeps completed tasks and marks the rest cancelled; guarded so a
   *  completed/cancelled plan can't be cancelled again and late events can't
   *  restart it. */
  const handleCancelPlan = async (planId: string) => {
    const plan = await taskPlanStore.getTaskPlan(accountId, planId)
    if (!plan) return
    if (!['draft', 'active', 'waiting_user', 'reviewing', 'failed'].includes(plan.status)) {
      toast.error('This plan can no longer be cancelled.')
      return
    }
    const ok = await confirm(
      `Cancel the task plan "${plan.title}"? \n\nIn-progress work never repeats automatically; completed tasks are kept, and the remaining tasks are marked cancelled.`,
      { danger: true },
    )
    if (!ok) return
    // Halt any active generation first so late tool results can't race the cancel.
    if (streaming) stop()
    const res = await taskEngine.cancelPlan(accountId, planId)
    if (res.ok) {
      setTaskPlan(res.plan)
      toast.success('Task plan cancelled — completed work preserved.')
    } else {
      toast.error(res.error ?? 'Could not cancel the plan.')
    }
  }

  // Delete the task list entirely (unlike cancel, which keeps the record).
  const handleClearPlan = async (planId: string) => {
    const plan = await taskPlanStore.getTaskPlan(accountId, planId)
    if (!plan) return
    const ok = await confirm(
      `Delete the task list "${plan.title}"? This removes the whole list and its tasks.`,
      { danger: true },
    )
    if (!ok) return
    // Stop any active generation so late tool results can't recreate it.
    if (streaming) stop()
    await taskPlanStore.deleteTaskPlan(accountId, planId)
    setTaskPlan(undefined)
    toast.success('Task list cleared.')
  }

  const regenerate = (assistantMessageId?: number | string) => {
    if (streaming || activeId === null) return
    const targetIndex = assistantMessageId == null
      ? messages.length - 1
      : messages.findIndex((m) => String(m.id) === String(assistantMessageId))
    if (targetIndex < 0 || messages[targetIndex]?.role !== 'assistant') return
    const lastUser = [...messages.slice(0, targetIndex)].reverse().find((m) => m.role === 'user')
    if (!lastUser) return
    void (async () => {
      try {
        await msgStore.deleteMessagesAfter(accountId, String(activeId), String(lastUser.id))
        setMessages((prev) => {
          const idx = prev.findIndex((m) => String(m.id) === String(lastUser.id))
          const next = idx < 0 ? prev : prev.slice(0, idx + 1)
          liveMessagesRef.current = { convId: String(activeId), messages: next }
          return next
        })
        activityOwnerRef.current = null
        turnSegmentsRef.current = []
        setTurnSegments([])
        void sendIn(activeId, lastUser.content, { appendUser: false })
      } catch (e) {
        toast.error(errorMessage(e))
      }
    })()
  }

  const thinkMore = (assistantMessageId?: number | string) => {
    if (streaming || activeId === null) return
    const targetIndex = assistantMessageId == null
      ? messages.length - 1
      : messages.findIndex((m) => String(m.id) === String(assistantMessageId))
    if (targetIndex < 0 || messages[targetIndex]?.role !== 'assistant') return
    const lastUser = [...messages.slice(0, targetIndex)].reverse().find((m) => m.role === 'user')
    if (!lastUser) return
    void (async () => {
      try {
        await msgStore.deleteMessagesAfter(accountId, String(activeId), String(lastUser.id))
        setMessages((prev) => {
          const idx = prev.findIndex((m) => String(m.id) === String(lastUser.id))
          const next = idx < 0 ? prev : prev.slice(0, idx + 1)
          liveMessagesRef.current = { convId: String(activeId), messages: next }
          return next
        })
        activityOwnerRef.current = null
        turnSegmentsRef.current = []
        setTurnSegments([])
        void sendIn(activeId, lastUser.content, { appendUser: false, thinkingLevel: 'high' })
      } catch (e) {
        toast.error(errorMessage(e))
      }
    })()
  }

  const continueGenerating = () => {
    if (streaming || activeId === null) return
    // Continue the last partial answer IN THE SAME BUBBLE: reuse its assistant
    // message id and pre-seed its content, so the continuation appends to the
    // existing row (no duplicate bubble, no duplicated text). The prior partial is
    // already in IndexedDB context, so we only send a continuation instruction.
    const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.outputTruncated)
    if (!last || !last.id) return
    void sendIn(activeId, 'Please continue your previous answer from where you left off. Continue it exactly, do not repeat what is already written.', {
      appendUser: false,
      continuePartial: { assistantId: String(last.id), priorContent: last.content },
    })
  }

  /** Continue executing a partially-completed execution contract (never a silent
   *  success or a bare retry): re-issue the execution, reusing the same message so
   *  completed tasks and partial results are preserved. */
  const continueExecution = () => {
    if (streaming || activeId === null) return
    const remaining = incompleteExecution?.remaining
    if (!remaining) return
    // Re-attach to the assistant message that owns this turn (or the last assistant
    // message) so the continuation extends the same bubble.
    const ownerId = activityOwnerRef.current
    const last =
      (ownerId && messages.find((m) => String(m.id) === ownerId)) ??
      [...messages].reverse().find((m) => m.role === 'assistant')
    void sendIn(
      activeId,
      `Please continue executing the task plan. These tasks are still outstanding and need to be completed (use update_task / complete_task, or report a concrete blocker): ${remaining
        .map((t) => `${t.title} (${t.status})`)
        .join('; ')}. Work exactly once — do not redo completed tasks.`,
      {
        appendUser: false,
        continuePartial:
          last && last.role === 'assistant'
            ? { assistantId: String(last.id), priorContent: last.content }
            : undefined,
      },
    )
    setIncompleteExecution(null)
  }

  /** Continue a RECONNECTED interrupted turn (persisted `generation.pending` from a
   *  mid-stream refresh) IN THE SAME BUBBLE — reuses the assistant message id + its
   *  partial content, exactly like continueGenerating, so no duplicate bubble. */
  const continueReconnect = () => {
    if (streaming || activeId === null || !reconnectContinue) return
    const { assistantId, content } = reconnectContinue
    setReconnectContinue(null)
    void sendIn(activeId, 'Please continue your previous answer from where you left off. Continue it exactly, do not repeat what is already written.', {
      appendUser: false,
      continuePartial: { assistantId, priorContent: content },
    })
  }

  const editMessage = async (convId: string | number, messageId: string | number, newContent: string): Promise<boolean> => {
    const mid = String(messageId)
    try {
      // Replace the edited user message, then REVERT the chat thread to it: delete
      // every later message (IndexedDB + state) so the edited message becomes the
      // latest user turn. Then regenerate the assistant reply from that edit.
      await msgStore.replaceMessageContent(accountId, mid, newContent)
      await msgStore.deleteMessagesAfter(accountId, String(convId), mid)
      messageViewCache.invalidate(accountId, String(convId))
      setMessages((prev) => {
        const idx = prev.findIndex((m) => String(m.id) === mid)
        if (idx === -1) return prev
        const edited = { ...prev[idx], content: newContent }
        return prev.map((m, i) => (i === idx ? edited : m)).slice(0, idx + 1)
      })
      // Clear stale per-turn state tied to the discarded tail.
      activityOwnerRef.current = null
      turnSegmentsRef.current = []
      setTurnSegments([])
      setIncompleteExecution(null)
      // Regenerate: run a fresh assistant turn in response to the edited user message.
      void sendIn(String(convId), newContent, { appendUser: false })
      return true
    } catch (e) {
      toast.error(errorMessage(e))
      return false
    }
  }

  const openLightbox = (assistantId: string, index: number) => {
    const msg = messages.find((m) => m.id === assistantId)
    const imgs = msg?.outputImages ?? []
    if (imgs[index]) setLightbox({ images: imgs, index })
  }

  /** Like/dislike an assistant response: store locally (survives reload) and
   *  mirror to the server for the admin analytics view. Re-clicking the same
   *  rating clears it. */
  const handleFeedback = useCallback(
    (assistantId: string, rating: 'like' | 'dislike') => {
      const convId = String(activeRef.current ?? activeId ?? '')
      if (!convId) return
      const current = messagesRef.current.find((m) => m.id === assistantId)?.feedback
      const next = current === rating ? undefined : rating
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantId ? { ...m, feedback: next } : m,
        ),
      )
      void (async () => {
        try {
          const msg = await msgStore.getMessage(accountId, assistantId)
          if (msg) {
            await msgStore.putMessage(accountId, { ...msg, feedback: next })
          }
          if (next) {
            await feedbackApi.rate(convId, assistantId, next, undefined, model || undefined)
          } else {
            await feedbackApi.clear(convId, assistantId)
          }
        } catch (e) {
          toast.error(errorMessage(e))
        }
      })()
    },
    [accountId, activeId, model, toast],
  )

  const showEmpty = activeId === null

  // sendIn owns the complete bridge chain for its captured conversation.
  // Re-registering here on activeId changes overwrote the project/agent handlers
  // on the FIRST send (new chat gets an id), and whenever a user switched chats
  // mid-turn. Only clear the handlers on account change/unmount, never navigation.
  useEffect(() => () => {
    disableLocalToolBridge()
    disableProjectToolBridge()
    disableAgentToolBridge()
    setProjectSettleListener(null)
    setAgentSettleListener(null)
    setApprovalResolver(null)
  }, [accountId])

  return (
    <div className={`flex h-full flex-col overflow-hidden ${chatUi.darkCodeBlocks ? 'md-code-dark' : ''} ${chatUi.reduceMotion ? 'md-reduce-motion' : ''}`}>
      <UpdateBanner />
      <div className="flex h-full min-h-0 overflow-hidden">
        <Sidebar
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          conversations={conversations.map((c) => ({ id: c.id, title: c.title, pinned: c.pinned, archived: c.archived }))}
          activeId={activeId}
          onSelect={(id) => setActiveId(String(id))}
          onNew={() => void newConversation()}
          onDeleted={(id) => void handleDeleted(id)}
          onRenamed={(id, title) => void handleRenamed(id, title)}
          onPin={(id, pinned) => void handlePinned(id, pinned)}
          onArchive={(id, archived) => void handleArchived(id, archived)}
          onOpenSettings={() => setShowSettings(true)}
          onOpenProject={isDesktop() ? () => setShowProject(true) : undefined}
          loading={loadingConversations}
        />

      <main className="flex h-full min-w-0 flex-1 flex-col bg-surface-0">
        <header className="flex items-center gap-2 border-b border-surface-2 px-3 py-2 pt-[max(var(--safe-top),0.5rem)] lg:hidden">
          <button onClick={() => setSidebarOpen(true)} className="rounded-lg p-2 text-ink-500 hover:bg-surface-2">
            <Menu size={20} />
          </button>
          <div className="flex items-center gap-2">
            <SingAIMark size={22} variant="idle" />
            <span className="text-sm font-semibold text-ink-900">Sing AI</span>
          </div>
          <div className="ml-auto"><ContextIndicator data={contextInfo} /></div>
        </header>

        {error && (
          <div className="mx-auto mt-3 w-full max-w-3xl px-6">
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2 text-sm text-red-600 dark:text-red-400">
              {error}
              <button onClick={() => setError(null)} className="float-right font-medium">×</button>
            </div>
          </div>
        )}

        <div className="relative flex-1">
          <div ref={scrollRef} onScroll={scroll.onScroll} className="absolute inset-0 overflow-y-auto [overflow-anchor:none]">
            {showEmpty ? (
              <LocalEmptyState
                onNew={() => void newConversation()}
                displayName={user?.username ?? (user?.email ? user.email.split('@')[0] : '')}
                onExample={(prompt) => {
                  void newConversation().then(() => setDraftPrompt(prompt))
                }}
              />
            ) : loadingMessages && messages.length === 0 ? (
              <MessageListSkeleton />
            ) : messages.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-ink-400">
                Start a conversation below.
              </div>
            ) : (
              <div ref={scroll.contentRef} className={`mx-auto flex max-w-3xl flex-col ${chatUi.compactMode ? 'gap-3' : 'gap-6'} px-4 py-6`}>
                {messages.map((m) => (
                  <MessageBubble
                    key={m.id}
                    message={m}
                    mediaAccountId={accountId}
                    streaming={m.streaming}
                    activityGroups={
                      activityOwnerRef.current !== null && String(m.id) === activityOwnerRef.current
                        ? activityGroups
                        : m.role === 'assistant'
                          ? restoredGroups(m)
                          : undefined
                    }
                    turnSegments={
                      activityOwnerRef.current !== null && String(m.id) === activityOwnerRef.current
                        ? turnSegments
                        : undefined
                    }
                    lastEventAt={
                      activityOwnerRef.current !== null && String(m.id) === activityOwnerRef.current
                        ? getLastEventAt
                        : undefined
                    }
                    canRegenerate={m.role === 'assistant' && !streaming}
                    onRegenerate={() => regenerate(m.id)}
                    onContinue={m.outputTruncated ? continueGenerating : undefined}
                    onAskUserAnswer={
                      m.pendingQuestion
                        ? (pendingId, answer) => void handleAskUserAnswer(pendingId, m.pendingQuestion!.conversationId, answer)
                        : undefined
                    }
                    onThinkMore={m.role === 'assistant' && !streaming ? () => thinkMore(m.id) : undefined}
                    onEditMessage={editMessage}
                    onOpenLightbox={(i) => openLightbox(m.id, i)}
                    onFeedback={m.role === 'assistant' && !streaming ? (r) => handleFeedback(String(m.id), r) : undefined}
                    feedback={m.feedback}
                    onViewSubagent={(callId) => {
                      const sub = m.subagents?.[callId]
                      if (sub) setViewingSubagent({ callId, role: sub.role, status: sub.status, message: sub.message, retryable: sub.retryable, output: sub.output })
                    else {
                      const segment = (m.trace?.activities ?? []).find((s) => s.id === `subagent-${callId}`)
                      if (segment) setViewingSubagent({ callId, role: segment.label, status: segment.status === 'active' ? 'running' : segment.status, message: segment.detail, output: typeof segment.output === 'string' ? segment.output : undefined })
                    }
                    }}
                  />
                ))}
              </div>
            )}
          </div>
          {scroll.detached && (
            <button
              onClick={scroll.jumpToLatest}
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

        <div className="hidden px-6 lg:block">
          <ContextIndicator data={contextInfo} />
        </div>

        {/* Unified Workspace: tasks + artifacts in one clean, collapsible strip.
            Renders nothing when the conversation has neither, keeping an ordinary
            chat clean. */}
        <WorkspacePanel
          plan={taskPlan}
          onCancelPlan={(id) => void handleCancelPlan(id)}
          onClearPlan={(id) => void handleClearPlan(id)}
          artifacts={documents}
          onPreview={(d) => setPreviewingDoc(d)}
          onEdit={(d) => setEditingDoc({ name: d.name, content: d.content })}
          onDownload={downloadDocument}
          onDelete={(name) => void deleteDoc(name)}
          editing={editingDoc}
          onEditingContent={(name, content) => setEditingDoc({ name, content })}
          onSaveEditing={() => void saveEditedDoc()}
          onCancelEditing={() => setEditingDoc(null)}
          defaultTab={taskPlan ? 'tasks' : 'artifacts'}
        />

        {/* Incomplete-execution notice: a compact, quiet inline line (not a chunky
            full-width strip) so transient state doesn't crowd the workspace. */}
        {incompleteExecution && incompleteExecution.remaining.length > 0 && (
          <div className="shrink-0 border-t border-amber-500/20 bg-amber-500/5">
            <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 px-4 py-1.5 lg:px-6">
              <AlertTriangle size={13} className="shrink-0 text-amber-500" />
              <span className="min-w-0 flex-1 truncate text-[12px] text-amber-700 dark:text-amber-300">
                {incompleteExecution.remaining.length} task
                {incompleteExecution.remaining.length === 1 ? '' : 's'} still outstanding.
              </span>
              <button
                type="button"
                onClick={continueExecution}
                className="shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                data-testid="incomplete-execution"
              >
                Continue executing
              </button>
            </div>
          </div>
        )}

        {/* Reconnect notice: a compact, quiet inline line. */}
        {reconnectContinue && messages.some((m) => String(m.id) === reconnectContinue.assistantId) && (
          <div className="shrink-0 border-t border-brand-500/20 bg-brand-500/5" data-testid="reconnect-continue">
            <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 px-4 py-1.5 lg:px-6">
              <span className="min-w-0 flex-1 truncate text-[12px] text-brand-700 dark:text-brand-300">
                Your last response was still being written when this page refreshed. Resume here.
              </span>
              <button
                type="button"
                onClick={continueReconnect}
                className="shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium text-brand-700 hover:bg-brand-500/10 dark:text-brand-300"
                data-testid="reconnect-continue-btn"
              >
                Continue
              </button>
            </div>
          </div>
        )}

        {/* Developer-mode debug stats for diagnosing why a response ended. */}
        {devMode && devStats && (
          <div className="shrink-0 border-t border-surface-2">
            <div className="mx-auto w-full max-w-3xl px-4 py-2 lg:px-6">
              <DevStatsPanel stats={devStats} />
            </div>
          </div>
        )}

        {isDesktop() && (
          <EditReviewBar
            accountId={accountId}
            conversationId={activeId}
            streaming={streaming && streamingConv === activeId}
          />
        )}

        <Composer
          models={models}
          model={model}
          onModelChange={setModel}
          onCommand={(action) => {
            if (action.kind === 'newChat') { void newConversation(); return }
            if (action.kind === 'mcp') {
              if (isDesktop()) setShowSettings(true)
              else toast.error('MCP server settings are available in the desktop workspace.')
              return
            }
            if (!activeId || !model || streaming) { toast.error('Open a conversation and wait for generation to finish before compacting.'); return }
            const conversationId = activeId
            void (async () => {
              const all = await msgStore.listMessages(accountId, conversationId)
              if (all.length < 2) { toast.error('There are not enough messages to compact.'); return }
              const result = await compactConversation(accountId, conversationId, model, { fromIndex: 0, toIndex: Math.max(0, all.length - 2) })
              if (result.ok) { setContextInfo((prev) => prev ? { ...prev, summarized: true } : prev); toast.success('Conversation compacted. Original messages are preserved.') }
              else toast.error(result.error ?? 'Could not compact the conversation.')
            })().catch((e) => toast.error(errorMessage(e)))
          }}
          onSend={(c, t, v, a) => {
            setDraftPrompt('')
            void sendMessage(c, t, v, a)
          }}
          onStop={stop}
          streaming={streaming && streamingConv === activeId}
          busyElsewhere={streaming && streamingConv !== activeId}
          limits={limits}
          initialPrompt={draftPrompt}
          projectFolder={isDesktop() ? activeProject : undefined}
          onPickProjectFolder={isDesktop() ? () => void handlePickProjectFolder() : undefined}
          onClearProjectFolder={isDesktop() ? () => void handleClearProjectFolder() : undefined}
          showAgentMode={isDesktop()}
          onTranscribe={
            user
              ? (audio, mime) =>
                  transcribeAudio(
                    audio,
                    `recording-${Date.now()}.${mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm'}`,
                    mime,
                    user.preferred_language && user.preferred_language !== 'en'
                      ? user.preferred_language.split('-')[0]
                      : undefined,
                  )
              : undefined
          }
        />

        {showSettings && (
          <SettingsModal
            onClose={() => setShowSettings(false)}
            onLocalDataCleared={handleLocalDataCleared}
          />
        )}
        {previewingDoc && (
          <HtmlPreviewModal
            name={previewingDoc.name}
            kind={previewingDoc.kind}
            content={previewingDoc.content}
            onClose={() => setPreviewingDoc(null)}
            onDelete={() => void deleteDoc(previewingDoc.name)}
          />
        )}
        {viewingSubagent && messages.some((m) => Boolean(m.subagents?.[viewingSubagent.callId]) || m.trace?.activities?.some((a) => a.id === `subagent-${viewingSubagent.callId}`)) && (
          <SubagentDetailModal sub={{ ...viewingSubagent, ...(messages.flatMap((m) => m.subagents?.[viewingSubagent.callId] ? [m.subagents[viewingSubagent.callId]] : [])[0] ?? {}) }} onClose={() => setViewingSubagent(null)} />
        )}
        {showMigration && (
          <MigrationModal
            accountId={accountId}
            onDone={() => void refreshList()}
            onClose={() => setShowMigration(false)}
          />
        )}
        {lightbox && (
          <ImageLightbox
            images={lightbox.images}
            initialIndex={lightbox.index}
            onClose={() => setLightbox(null)}
          />
        )}
        <Suspense fallback={<span role="status" className="sr-only">Loading panel…</span>}>
          {showProject && (
            <WorkspaceExplorer
              onClose={() => setShowProject(false)}
              onProjectChanged={(ws) => void applyProjectFolderToChat(ws)}
            />
          )}
        </Suspense>
      </main>
      </div>
    </div>
  )
}

/** Humanize a tool / subagent-role id into a user-facing label (e.g. web_search → Web search). */
function trimDetail(s: string): string {
  const t = String(s).replace(/\s+/g, ' ').trim()
  return t.length > 160 ? `${t.slice(0, 157)}…` : t
}

function toolErrorDetail(toolName: string, result: string): string {
  if (toolName === 'web_search') {
    const lower = result.toLowerCase()
    if (lower.includes('monthly credit limit')) return 'Monthly credit limit reached for this account'
    if (lower.includes('global credit budget')) return 'Global web search credit budget reached'
  }
  return trimDetail(result)
}

/** Download a persisted document as a real file with its agent-chosen filename.
 *  Content is saved raw (no server generation); the MIME type is guessed from
 *  the extension map (`fileKinds`). In the Tauri shell this routes through the
 *  native OS save dialog (webview downloads are silent/unreliable there). */
function downloadDocument(doc: LocalDocument): void {
  const type = mimeForExtension(doc.name, doc.kind)
  void saveTextFile(doc.content, doc.name, type)
}

/** Heuristic for an answer that was CUT OFF mid-stream: it ends mid-word (a trailing
 *  letter/digit) or on a trailing clause (`:`, `,`, `-`, `;`). Everything else —
 *  sentence punctuation (`. ! ? …`), quotes/parens, and emoji/symbols — is treated
 *  as COMPLETE, so a finished answer ending in an emoji is never flagged. */
/** Heuristic for detecting a stream that was cut off mid-utterance (vs. a
 *  natural completion). Exported for regression testing. Only clause punctuation
 *  and a trailing letter/digit mark a cut; emoji, symbols, terminal punctuation,
 *  and closing quotes/parens are treated as deliberate endings. */
export function looksInterrupted(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  const last = t[t.length - 1]
  // Trailing clause punctuation → cut.
  if (last === ':' || last === ',' || last === '-' || last === ';') return true
  // A trailing connective/preposition is a strong cut signal ("...computed with").
  // A trailing content word is NOT: short complete answers end on one
  // ("Kimi K3.1 Pro", "Result is 42"), so flagging those is a false positive.
  const lastWord = (t.match(/[A-Za-z]+$/) ?? [''])[0].toLowerCase()
  const dangling = new Set([
    'a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'by',
    'for', 'from', 'with', 'without', 'into', 'onto', 'about', 'as', 'than',
    'that', 'which', 'who', 'whose', 'is', 'are', 'was', 'were', 'be', 'been',
    'will', 'would', 'can', 'could', 'should', 'if', 'when', 'while', 'because',
  ])
  return dangling.has(lastWord)
}

function blankAssistant(id: string, convId: string): ViewMessage {
  return { id, accountId: '', conversationId: convId, role: 'assistant', content: '', createdAt: Date.now() }
}

interface LocalEmptyStateProps {
  onNew: () => void
  displayName: string
  onExample: (prompt: string) => void
}

function LocalEmptyState({ onNew, displayName, onExample }: LocalEmptyStateProps) {
  const firstName = displayName?.trim() || ''
  const examples = [
    'Explain a difficult idea simply',
    'Help me write something',
    'Brainstorm a few creative ideas',
    'Analyze a file or image',
  ]
  return (
    <div className="animate-fade-in flex h-full flex-col items-center justify-center px-6 text-center">
      <div className="mb-5 flex items-center justify-center">
        <SingAIMark size={58} variant="hover" />
      </div>
      <h1 className="text-2xl font-semibold tracking-tight text-ink-900">Welcome{firstName ? `, ${firstName}` : ''}</h1>
      <p className="mt-2 max-w-md text-[0.95rem] text-ink-500">What would you like to work on?</p>
      <div className="mt-7 grid w-full max-w-xl grid-cols-1 gap-2.5 sm:grid-cols-2">
        {examples.map((example) => (
          <button
            key={example}
            onClick={() => onExample(example)}
            className="rounded-xl border border-surface-3/90 bg-surface-1 px-4 py-3.5 text-left text-sm text-ink-700 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-all duration-150 hover:-translate-y-0.5 hover:border-brand-400/70 hover:bg-surface-2/80 hover:text-ink-900 hover:shadow-sm"
          >
            {example}
          </button>
        ))}
      </div>
      <button onClick={onNew} className="mt-6 inline-flex items-center gap-2 rounded-xl bg-brand-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition-all duration-150 hover:bg-brand-500 active:scale-[0.98]">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" />
          <path d="M12 8v6" /><path d="M9 11h6" />
        </svg>
        Start new conversation
      </button>
    </div>
  )
}

async function currentWorkingId(accountId: string, convId: string): Promise<string | undefined> {
  const imgs = await attStore.listConversationImages(accountId, convId)
  return imgs[0]?.id
}

/** Build a version label for each output image. The last is the "current working"
 *  version; earlier ones are prior versions. */
/** Build display groups from a persisted message's restored tool activity, so a
 *  reloaded turn shows its tool/subagent narrative (not just the final answer). */
const _restoredGroupsCache = new WeakMap<object, import('../lib/activity').ActivityGroup[]>()
function restoredGroups(m: ViewMessage): import('../lib/activity').ActivityGroup[] {
  const cached = _restoredGroupsCache.get(m)
  if (cached) return cached
  const result = _restoredGroupsCompute(m)
  _restoredGroupsCache.set(m, result)
  return result
}

function _restoredGroupsCompute(m: ViewMessage): import('../lib/activity').ActivityGroup[] {
  if (m.trace?.activities?.length) return groupTrace({ items: m.trace.activities.map((a) => ({ ...a, kind: a.kind as ActivityKind, status: a.status as ActivityStatus, output: typeof a.output === 'string' ? a.output : undefined, subagentCallId: a.kind === 'subagent' && a.id.startsWith('subagent-') ? a.id.slice(9) : undefined })), groups: [] })
  const items = (m.toolActivity ?? []).map((t) => ({
    id: String(t.id),
    kind: 'tool' as const,
    label: t.name,
    detail: t.display_result,
    output: typeof t.result === 'string' ? t.result : undefined,
    status: (t.status === 'error' ? 'failed' : t.status === 'start' ? 'active' : 'completed') as
      | 'failed'
      | 'active'
      | 'completed',
  }))
  if (items.length === 0) return []
  return groupTrace({ items, groups: [] })
}

function buildLabels(count: number): { text: string; kind: 'generated' | 'edited' | 'upload' }[] {
  const out: { text: string; kind: 'generated' | 'edited' | 'upload' }[] = []
  for (let i = 0; i < count; i++) {
    const last = i === count - 1
    out.push({
      text: last ? 'Current' : `v${i + 1}`,
      kind: i === 0 ? 'generated' : 'edited',
    })
  }
  return out
}

/** Convert a base64 data URL back to a Blob. */
function dataUrlToBlob(dataUrl: string, mime: string): Blob {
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
