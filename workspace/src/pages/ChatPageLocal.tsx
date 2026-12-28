import { AppLink } from '../components/AppLink'
import { clearChatParams, navigate, pageUrl } from '../lib/navigation'
import { useConversationRun } from '../lib/conversationRun'
import { MessageQueue } from '../components/MessageQueue'
import { branchRows, linkMedia } from '../lib/storage/branch'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { lazy, Suspense } from 'react'
import { Menu, PanelRight, AlertTriangle, FolderTree, MoreHorizontal, Eye, EyeOff } from 'lucide-react'
import { metaApi, ApiError, getLocalToolHandler, inferChat, transcribeAudio, feedbackApi, postToolResult, type LimitInfo, type ModelInfo, type ToolActivity, type AttachmentInput } from '../lib/api'
import { Composer, type ComposerDraft, type PendingAttachment } from '../components/Composer'
import { AskUserPanel } from '../components/AskUserPanel'
import { haptic } from '../lib/haptics'
import { MessageBubble } from '../components/MessageBubble'
import { Sidebar } from '../components/Sidebar'
import { CommandPalette } from '../components/CommandPalette'
import { canUpdate, updates } from '../lib/updateCheck'
import { openDB } from '../lib/storage/database'
import { registerBackHandler } from '../lib/androidBack'
import { SettingsModal } from '../components/SettingsModal'
import { ImageLightbox } from '../components/ImageLightbox'
import { ChatGreeting, ChatSuggestions } from '../components/ChatWelcome'
import { ShareChat } from '../components/ShareChat'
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
  currentWorkspace,
  projectContextLines,
} from '../lib/projectTools'
import { useAuth } from '../lib/auth'
import { useChatUi, getChatUi, setChatUi } from '../lib/chatUi'
import { useToast } from '../lib/toast'
import { useConfirm } from '../lib/confirm'
import { errorMessage } from '../lib/mutation'
import { useSmartScroll } from '../lib/useSmartScroll'
import { useScreenWakeLock } from '../lib/useScreenWakeLock'
import * as convStore from '../lib/storage/conversations'
import * as msgStore from '../lib/storage/messages'
import * as attStore from '../lib/storage/attachments'
import * as pqStore from '../lib/storage/pendingQuestions'
import * as docStore from '../lib/storage/documents'
import type { LocalDocument } from '../lib/storage/documents'
import { ChatLibrary, type LibraryView } from '../components/ChatLibrary'
import { methodForKind, mimeForExtension } from '../lib/fileKinds'
import { MAX_FILES_PER_MESSAGE, MAX_TOTAL_BYTES, formatBytes } from '../lib/attachmentLimits'
import { newId, type LocalConversation, type LocalMessage, type LocalMessageAttachment } from '../lib/storage/interface'
import { saveMediaContext, selectMediaForTurn, storedToAttachment } from '../lib/mediaContext'
import { buildStickyAttachments } from '../lib/attachmentContext'
import { messageViewCache } from '../lib/chatViewCache'
import { saveImageSource, saveTextFile } from '../lib/nativeSave'
import { enableLocalToolBridge, disableLocalToolBridge } from '../lib/localTools'
// Desktop agent tools (Codex-style file editing + command execution).
import { beginAgentRun, enableAgentToolBridge, disableAgentToolBridge, setApprovalResolver, setAgentSettleListener, setAgentResultListener } from '../lib/agentTools'
import { EditReviewBar } from '../components/EditReviewBar'
import { conversationTitle } from '../lib/chatExperience'
import { emptyThinking, precedingCommentary, subToolArguments } from '../lib/activityDisplay'
import { TurnProgress } from '../components/TurnProgress'
import { ArtifactCard } from '../components/ArtifactCard'
import { binarySource, artifactsByTurn, watchArtifactWrites } from '../lib/artifactPreview'
import { HtmlPreviewModal } from '../components/HtmlPreviewModal'
import { SubagentDetailModal, type SubagentFeedEvent } from '../components/SubagentDetailModal'
import { createLatestThrottle, createCoalescedPersist } from '../lib/streaming'
import * as taskEngine from '../lib/taskEngine'
import * as taskPlanStore from '../lib/storage/taskPlans'
import type { TaskPlanRecord } from '../lib/storage/taskPlans'
import { conversationToolContext } from '../lib/turnContext'
import { RecoveryNotice } from '../components/RecoveryNotice'
import { ReturnNudge } from '../components/ReturnNudge'
import { useWorkspaceUpdates } from '../lib/useWorkspaceUpdates'
import { WorkspacePanel } from '../components/WorkspacePanel'
import { DevStatsPanel } from '../components/DevStatsPanel'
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
  type ActivityStatus,
  type TurnSegment,
} from '../lib/activity'
import { buildContextForTurn, indicatorEstimate } from '../lib/contextManager'
import { compactConversation, prepareContextForTurn } from '../lib/compaction'
import { inputBudget } from '../lib/contextBudget'
import { commandErrorPreview, toolPresentation } from '../lib/toolPresentation'
import { lineCount, trackToolDrafts } from '../lib/toolDrafts'
import { appendSubagentFeed } from '../lib/subagentFeed'
import { VerificationBanner } from '../components/VerificationBanner'
import { memoryContext, organizeTurn } from '../lib/chatOrganizer'
import { MEMORY_CHANGE } from '../lib/storage/memories'
import { readAssistantSetup } from '../lib/assistantSetup'
import { getAgentMode } from '../lib/agentMode'

/** Lifecycle kinds that are internal plumbing and never rendered in the transcript. */
const HIDDEN_ACTIVITY_KINDS = new Set(['request', 'saving', 'capability'])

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
  passRate?: number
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

const HISTORY_BATCH = 80

function isQuestionAnswer(message: LocalMessage) {
  return message.role === 'tool' || (message.role === 'user' && message.id.startsWith('ans-'))
}

function hasEmbeddableAttachment(attachments?: PendingAttachment[]) {
  const supportedExtensions = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|txt|csv|tsv|md|markdown|json|jsonl|ndjson|xml|yaml|yml|toml|ini|cfg|conf|log|html?|css|js|jsx|ts|tsx|py|rs|go|java|c|h|cpp|cs|rb|php|kt|swift|scala|lua|r|pl|sql|sh|ps1|bat)$/i
  return (attachments ?? []).some((attachment) => {
    const mime = attachment.mime.toLowerCase()
    return mime.startsWith('text/')
      || ['application/pdf', 'application/json', 'application/xml', 'application/javascript', 'application/toml', 'application/rtf', 'application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.presentation', 'application/epub+zip'].includes(mime)
      || supportedExtensions.test(attachment.name)
  })
}

function chatTitle(text: string, attachments?: PendingAttachment[]) {
  const label = text === '[attachment]' ? attachments?.[0]?.name ?? text : text
  return conversationTitle(label)
}

type RestartDrafts = {
  activeId: string | null
  newChatId: string
  drafts: Map<string, ComposerDraft>
  pendingProject: WorkspaceInfo | null
  newProjectGroup: string
}

// Handoff is account-scoped, only written for a confirmed install, and
// consumed once. Waiting here avoids racing the first keystrokes on restart.
export function ChatPageLocal() {
  const { user } = useAuth()
  const key = String(user?.id ?? 'guest') + ':restart-drafts'
  const [saved, setSaved] = useState<RestartDrafts | null | undefined>(canUpdate ? undefined : null)
  useEffect(() => {
    if (!canUpdate) return
    let canceled = false
    void openDB().then(db => db.get('settings', key)).then(value => {
      if (!canceled) setSaved(value?.drafts instanceof Map ? value : null)
    }).catch(() => { if (!canceled) setSaved(null) })
    return () => { canceled = true }
  }, [key])
  if (saved === undefined) return null
  return <ChatSession saved={saved} restartKey={key} />
}

function ChatSession({ saved, restartKey }: { saved: RestartDrafts | null; restartKey: string }) {
  const { user } = useAuth()
  useEffect(() => {
    if (saved) void openDB().then(db => db.delete('settings', restartKey)).catch(() => undefined)
  }, [saved, restartKey])
  const [assistantSetup, setAssistantSetup] = useState(readAssistantSetup)
  const chatUi = useChatUi()
  const toast = useToast()
  const confirm = useConfirm()
  const accountId = String(user?.id ?? 'guest')
  const personalized = user?.personalization_enabled === true
  const allowMemory = useRef(personalized)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  useEffect(() => {
    const openPalette = () => setCommandPaletteOpen(true)
    window.addEventListener('sing:open-command-palette', openPalette)
    return () => window.removeEventListener('sing:open-command-palette', openPalette)
  }, [])
  const [conversations, setConversations] = useState<LocalConversation[]>([])
  const [activeId, setActiveId] = useState<string | null>(() => {
    try {
      const q = pageUrl().searchParams
      if (q.get('conv')) return q.get('conv')
      if (q.get('prompt')) return null
      if (saved) return saved.activeId
      if (getChatUi().openNewChatOnStart) return null
      return localStorage.getItem(`singai:localactive:${accountId}`) || null
    } catch {
      return null
    }
  })
  const [historyRevision, setHistoryRevision] = useState(0)
  const [lastRevert, setLastRevert] = useState<{ conversationId: string; versionId: string } | null>(null)
  const [deletedConversations, setDeletedConversations] = useState<LocalConversation[]>([])
  const [lastDeleted, setLastDeleted] = useState<string | null>(null)
  const [continuityId, setContinuityId] = useState(activeId)
  const [firstVisible, setFirstVisible] = useState(0)
  const scrollAnchor = useRef<{ height: number; top: number } | null>(null)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [limits, setLimits] = useState<LimitInfo | null>(null)
  const [model, setModel] = useState('')
  const [headerEffort, setHeaderEffort] = useState('low')
  const [draftPrompt, setDraftPrompt] = useState('')
  const [newChatId, setNewChatId] = useState(() => saved?.newChatId ?? newId())
  const drafts = useRef(saved?.drafts ?? new Map<string, ComposerDraft>())
  const runningTools = useRef(0)
  const draftId = activeId ?? newChatId
  if (!drafts.current.has(draftId)) drafts.current.set(draftId, { text: '' })
  const saveDraft = useCallback((next: ComposerDraft, restoreIfEmpty = false) => {
    const current = drafts.current.get(draftId)
    if (!current || (restoreIfEmpty && (current.text || current.attachments?.length))) return
    drafts.current.set(draftId, next)
  }, [draftId])
  const { run, state, sessions, generatingIds, unreadIds } = useConversationRun<ViewMessage>(draftId)
  const { messages, streaming, preparingChat, pendingSubmission, attachmentEmbedding, activityGroups,
    turnSegments, reconnectNotice, incompleteExecution, devStats, contextInfo, queue, paused } = state
  const { setMessages, setStreaming, setPreparingChat, setPendingSubmission, setAttachmentEmbedding,
    setActivityGroups, setTurnSegments, setReconnectNotice, setIncompleteExecution, setDevStats, setContextInfo,
    preparing, turnConvRef, stopRef, streamingAssistantId, userCancelledRef, activityTrace,
    turnSegmentsRef, activityOwnerRef, thinkingPhaseRef, thinkingPhaseSeq, lastEventAtRef,
    executionContractRef, planToolsTouchedRef, lastEffortRef, lastVariantRef, turnFlushRef,
    turnFinalizationRef, streamTargetRef, organizer, answeringRef, liveQuestionsRef } = run
  useScreenWakeLock(generatingIds.length > 0)
  const selectedDraft = useRef(draftId)
  useLayoutEffect(() => { selectedDraft.current = draftId }, [draftId])
  useLayoutEffect(() => {
    const cancelOrganizers = () => { for (const item of sessions.values()) item.organizer.current?.abort() }
    allowMemory.current = personalized
    const invalidate = (event: Event) => {
      if ((event as CustomEvent).detail === accountId) cancelOrganizers()
    }
    window.addEventListener(MEMORY_CHANGE, invalidate)
    return () => {
      allowMemory.current = false
      cancelOrganizers()
      window.removeEventListener(MEMORY_CHANGE, invalidate)
    }
  }, [accountId, personalized, sessions])
  const [showSettings, setShowSettings] = useState<boolean | 'updates'>(false)
  const [library, setLibrary] = useState<LibraryView | null>(null)
  const [newProjectGroup, setNewProjectGroup] = useState(saved?.newProjectGroup ?? '')
  const requestedFile = useRef<docStore.LibraryFile | null>(null)
  /** Workspace extension: the project explorer modal (desktop only). */
  const [showProject, setShowProject] = useState(false)
  /** Desktop only: folder chosen for a new chat before its first message is sent. */
  const [pendingProject, setPendingProject] = useState<WorkspaceInfo | null>(saved?.pendingProject ?? null)
  const [error, setError] = useState<string | null>(null)
  /** The live task plan for the active conversation (re-read on change; undefined = none). */
  const [taskPlan, setTaskPlan] = useState<TaskPlanRecord | undefined>(undefined)
  const [taskPlanRefresh, setTaskPlanRefresh] = useState(0)
  const { unreadTabs, markWorkspace, seenWorkspace, resetWorkspace } = useWorkspaceUpdates(accountId, activeId)
  const toggleWorkspace = () => {
    window.dispatchEvent(new Event('sing:undock-review-panel'))
    setSidebarOpen(false)
    setWorkspaceOpen(open => !open)
  }
  /** Full-screen image lightbox state, when a viewer is open. */
  const [lightbox, setLightbox] = useState<{ images: string[]; index: number } | null>(null)
  const [reusableImage, setReusableImage] = useState<{ src: string; name: string; mime: string } | undefined>()
  /** An image the user chose to edit/use-as-reference; forwarded on the next send. */
  const pendingImageRef = useRef<{ name: string; mime: string; dataUrl: string } | null>(null)
  const [compactingId, setCompactingId] = useState<string | null>(null)
  const getLastEventAt = useCallback(() => lastEventAtRef.current, [lastEventAtRef])
  const activeRef = useRef<string | null>(null)
  const handlePlanChanged = useCallback((id: string, newWork?: boolean) => {
    if (newWork) markWorkspace(id, 'tasks')
    if (activeRef.current === id) setTaskPlanRefresh(v => v + 1)
  }, [markWorkspace])
  useLayoutEffect(() => { activeRef.current = activeId }, [activeId])
  const devMode = useDevMode()
  /** Persistent documents for the active conversation (agent/subagent file workspace). */
  const [documents, setDocuments] = useState<LocalDocument[]>([])
  const [selectedDoc, setPreviewingDoc] = useState<LocalDocument | null>(null)
  const previewingDoc = selectedDoc?.conversationId === activeId && selectedDoc.accountId === String(accountId)
    ? documents.find((doc) => doc.id === selectedDoc.id || doc.name === selectedDoc.name) : undefined
  const previewDocked = !!previewingDoc
  const artifactCards = useMemo(() => artifactsByTurn(documents, messages), [documents, messages])
  const documentRequest = useRef(0)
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
      [!!library, () => setLibrary(null)],
      [!!previewingDoc, () => setPreviewingDoc(null)],
      [!!lightbox, () => setLightbox(null)],
      [!!editingDoc, () => setEditingDoc(null)],
      [showProject, () => setShowProject(false)],
      [!!showSettings, () => setShowSettings(false)],
    ]
    const open = closers.find(([isOpen]) => isOpen)
    if (!open) return
    return registerBackHandler(open[1])
  }, [viewingSubagent, previewingDoc, lightbox, editingDoc, showProject, showSettings])

  const refreshDocs = useCallback(async (convId: string | null, autoOpen?: (docs: LocalDocument[]) => LocalDocument | undefined) => {
    if (activeRef.current !== convId) return
    const request = ++documentRequest.current
    if (!convId) {
      setDocuments([])
      return
    }
    try {
      const docs = await docStore.listConversationDocuments(accountId, convId)
      if (activeRef.current !== convId || request !== documentRequest.current) return
      setDocuments(docs)
      const requested = requestedFile.current
      if (requested?.conversationId === convId) {
        requestedFile.current = null
        const file = docs.find((doc) => doc.id === requested.id && doc.name === requested.name)
        if (file) setPreviewingDoc(file)
        return
      }
      const fileToOpen = autoOpen?.(docs)
      if (fileToOpen) setPreviewingDoc((current) => current ?? fileToOpen)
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
    if (activeRef.current !== cid) return
    setEditingDoc(null)
    if (previewingDoc) setWorkspaceOpen(false)
  }, [accountId, editingDoc, previewingDoc, refreshDocs])
  /** An assistant turn that was STILL STREAMING when the page refreshed (persisted
   *  `generation.pending`). Set on mount reconcile so a "Continue" affordance can
   *  resume it in the same bubble after reconnect. */
  const [reconnectContinue, setReconnectContinue] = useState<{ assistantId: string; content: string } | null>(null)

  /** Update the activity trace and refresh its grouped view (imperative, turn-scoped). */
  /** Replace the live turn's segments (ref first so the stream never reads stale). */
  const applySegments = useCallback((fn: (s: TurnSegment[]) => TurnSegment[]) => {
    turnSegmentsRef.current = fn(turnSegmentsRef.current)
    setTurnSegments(turnSegmentsRef.current)
  }, [turnSegmentsRef, setTurnSegments])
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
          modelLabel: a.modelLabel,
          changeId: a.changeId,
          status: a.status ?? 'active',
          startedAt: a.startedAt,
        }),
      )
    }
  }, [applySegments, activityTrace, setActivityGroups])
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
  }, [applySegments, activityTrace, setActivityGroups])
  /** Mark every running activity terminal (done, cancelled, or failed). */
  const settleCurrentActivity = useCallback((status: ActivityStatus) => {
    const t = settleAll(activityTrace.current, status)
    activityTrace.current = t
    setActivityGroups(groupTrace(t))
    applySegments((s) => settleAllSegments(s, status))
  }, [applySegments, activityTrace, setActivityGroups])
  const lastMsgContentLen = messages[messages.length - 1]?.content?.length ?? 0
  const scroll = useSmartScroll<HTMLDivElement>({
    follow: streaming,
    contentKey: `${activeId ?? ''}:${messages.length}:${lastMsgContentLen}:${turnSegments.length}:${activityGroups.length}`,
  })
  const scrollRef = scroll.ref
  useLayoutEffect(() => {
    const anchor = scrollAnchor.current
    const container = scrollRef.current
    if (container && anchor) container.scrollTop = anchor.top + container.scrollHeight - anchor.height
    scrollAnchor.current = null
  }, [firstVisible, scrollRef])
  const showEarlier = () => {
    const container = scrollRef.current
    if (container) scrollAnchor.current = { height: container.scrollHeight, top: container.scrollTop }
    setFirstVisible((current) => Math.max(0, current - HISTORY_BATCH))
  }

  useEffect(() => {
    const syncAssistantSetup = () => {
      const next = readAssistantSetup()
      setAssistantSetup(next)
    }
    window.addEventListener('singai:assistant-setup-updated', syncAssistantSetup)
    return () => window.removeEventListener('singai:assistant-setup-updated', syncAssistantSetup)
  }, [])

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
        const allConvs = await convStore.listConversations(accountId, true)
        const convs = allConvs.filter((conversation) => conversation.deletedAt === undefined)
        if (cancelled) return
        setConversations(convs)
        setDeletedConversations(allConvs.filter((conversation) => conversation.deletedAt !== undefined))
        // Home-page / deep-link handoff: `/?conv=<id>` opens that conversation,
        // `/?prompt=<text>` pre-fills the composer for a new chat. Consumed once,
        // then the query is cleared so a refresh doesn't re-trigger it.
        const q = pageUrl().searchParams
        const deepConv = q.get('conv')
        const deepPrompt = q.get('prompt')
        if (deepConv && convs.some((c) => c.id === deepConv)) {
          setActiveId(deepConv)
        } else if (deepPrompt || (activeRef.current && !convs.some((conversation) => conversation.id === activeRef.current && !conversation.archived))) {
          setActiveId(null)
        }
        if (deepPrompt) {
          setDraftPrompt(deepPrompt)
        }
        if (q.has('conv') || q.has('prompt')) clearChatParams()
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
    setWorkspaceOpen(false)
    setPreviewingDoc(null)
    setEditingDoc(null)
    setReconnectContinue(null)
    setReusableImage(undefined)
    setTaskPlan(undefined)
    setLightbox(null)
    pendingImageRef.current = null
    setFirstVisible(0)
    try {
      const key = `singai:localactive:${accountId}`
      if (activeId === null) localStorage.removeItem(key)
      else {
        localStorage.setItem(key, activeId)
        localStorage.setItem(`singai:lastvisited:${accountId}`, activeId)
      }
    } catch {}
    if (activeId === null) {
      setLoadingMessages(false)
      setMessages([])
      setDocuments([])
      scroll.jumpToLatest()
      return
    }
    void refreshDocs(activeId)
    scroll.jumpToLatest()
    // In-flight and queued turns already own a complete, live snapshot. A
    // coalesced IndexedDB read could roll back the last several token chunks.
    if (run.retained) {
      setLoadingMessages(false)
      setFirstVisible(Math.max(0, run.state.messages.length - HISTORY_BATCH))
      return
    }
    // Fast path: this conversation's fully-loaded (hydrated) list is already in
    // memory from an earlier switch this session. Re-open it in O(1) — no
    // IndexedDB read, no image re-encode — so switching back to a large chat is
    // instant instead of re-hydrating every generated image on the main thread.
    const cachedView = messageViewCache.get(accountId, activeId)
    if (cachedView && cachedView.length > 0) {
      setLoadingMessages(false)
      const last = cachedView.at(-1) as ViewMessage | undefined
      if (last?.role === 'assistant' && last.generation?.pending && !last.pendingQuestion && last.content.trim()) {
        setReconnectContinue({ assistantId: String(last.id), content: last.content })
      }
      setMessages(cachedView as ViewMessage[])
      setFirstVisible(Math.max(0, cachedView.length - HISTORY_BATCH))
      scroll.jumpToLatest()
      return
    }
    let cancelled = false
    setLoadingMessages(true)
    setMessages([])
    void (async () => {
      try {
        const [stored, media] = await Promise.all([
          msgStore.listMessages(accountId, activeId),
          attStore.listConversationAttachments(accountId, activeId).catch(() => []),
        ])
        const rows = linkMedia(stored, media)
        if (cancelled) return
        // Include legacy answers in context but keep them out of the transcript.
        let view = rows.filter((m) => !isQuestionAnswer(m)).map((m) => {
          // Restore the persisted turn trace (reasoning + activity rows) so a
          // reload shows the full working narrative, not just the final answer.
          const t = m.trace
          const flags = { failed: m.generation?.failed, errorMessage: m.generation?.errorMessage, errorCode: m.generation?.errorCode, isGuest: user?.role === 'guest', outputTruncated: m.generation?.truncated, incompleteReason: m.generation?.incompleteReason }
          if (!t) return { ...m, ...flags }
          return {
            ...m,
            ...flags,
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
        // The gallery lazily resolves media IDs as visible Blob URLs.
        // Restore any paused ask_user question for this conversation (survives
        // refresh / navigation): attach it to the last assistant message.
        const pending = await pqStore.listPendingQuestions(accountId)
        if (cancelled || activeRef.current !== activeId || turnConvRef.current === activeId) return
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
        setFirstVisible(Math.max(0, view.length - HISTORY_BATCH))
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
  }, [activeId, accountId, historyRevision])

  // ---- LIVE context stats ------------------------------------------------
  // Recompute the context indicator as the conversation grows, edits, or compacts
  // — not just at send time. Debounced so streaming delta bursts (which setMessages
  // heavily) collapse into one recompute. Reads live IndexedDB history via the
  // same pure budgeting path the send uses; `sendIn` still sets an accurate value
  // at send time, this keeps it fresh afterward.
  useEffect(() => {
    if (activeId === null) {
      const budget = inputBudget(models.find((m) => m.full_id === model) ?? {})
      setContextInfo({ used: 0, capacity: budget.contextWindow, reservedOutput: budget.reservedOutput,
        unknown: !budget.contextWindow, summarized: false, approximate: true })
      return
    }
    if (streaming) return
    if (compactingId === activeId) return
    let cancelled = false
    const timer = setTimeout(async () => {
      const selectedModel = models.find((m) => m.full_id === model) ?? { full_id: model }
      try {
        const build = await buildContextForTurn(accountId, activeId, '', selectedModel, { keepRecentWindow: 14 })
        if (cancelled || activeRef.current !== activeId) return
        const reported = build.lastInput
        const est = { ...indicatorEstimate(build), ...(reported ? { used: reported.inputTokens!, exact: reported.usageSource === 'provider' } : {}) }
        setContextInfo({
          used: est.used,
          capacity: est.capacity,
          reservedOutput: est.reservedOutput,
          unknown: est.capacity === 0,
          summarized: !!build.summary,
          approximate: reported == null || reported.usageSource !== 'provider',
        })
      } catch {
        /* storage unavailable in private mode — leave the indicator as-is */
      }
    }, 350)
    return () => { cancelled = true; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, activeId, accountId, model, models, streaming, compactingId])

  // New chat: show the "Welcome, {name} / Start a new conversation" empty state.
  // We do NOT create a placeholder conversation: activeId is null, so the empty
  // state renders, and a conversation is created fresh only when the user actually
  // sends a message (sendMessage handles activeId===null).
  const newConversation = async (group = '') => {
    setNewProjectGroup(group)
    requestedFile.current = null
    if (!activeRef.current) drafts.current.delete(newChatId)
    setNewChatId(newId())
    setDraftPrompt('')
    setSidebarOpen(false)
    setError(null)
    setActiveId(null)
    setPendingProject(null)
    setDocuments([])
    setWorkspaceOpen(false)
    setPreviewingDoc(null)
    setEditingDoc(null)
    scroll.jumpToLatest()
  }

  // Native desktop menu actions use the same handlers as the in-app controls.
  // Keep the current handlers in a ref so the Tauri listener only needs to be
  // registered once, while still seeing the latest conversation state.
  const nativeMenuAction = useRef<(action: string) => void>(() => {})
  nativeMenuAction.current = (action) => {
    if (action === 'new-chat') void newConversation()
    if (action === 'settings') setShowSettings(true)
    if (action === 'search-conversations') {
      const isMac = /mac/i.test(navigator.platform)
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'k',
        ctrlKey: !isMac,
        metaKey: isMac,
        bubbles: true,
      }))
    }
  }
  useEffect(() => {
    if (!isDesktop()) return
    let unlisten: (() => void) | undefined
    let cancelled = false
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<string>('workspace-menu-action', ({ payload }) => nativeMenuAction.current(payload)),
    ).then((stop) => {
      if (cancelled) stop()
      else unlisten = stop
    }).catch((error) => console.error('Unable to register desktop menu actions', error))
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  // Tauri reports OS file drops as paths rather than DOM File objects. Convert
  // only the user's explicit drops to Files and hand them to Composer's normal
  // validation pipeline; read sequentially so large batches stay bounded.
  useEffect(() => {
    if (!isDesktop()) return
    let unlisten: (() => void) | undefined
    let cancelled = false
    void import('@tauri-apps/api/webview').then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (payload.type === 'enter') {
          window.dispatchEvent(new CustomEvent('singai:native-file-drag', { detail: true }))
          return
        }
        if (payload.type === 'leave') {
          window.dispatchEvent(new CustomEvent('singai:native-file-drag', { detail: false }))
          return
        }
        if (payload.type !== 'drop') return
        window.dispatchEvent(new CustomEvent('singai:native-file-drag', { detail: false }))
        if (!payload.paths.length) return
        void (async () => {
          const files: File[] = []
          let totalBytes = 0
          for (const path of payload.paths.slice(0, MAX_FILES_PER_MESSAGE)) {
            try {
              const dropped = await workspaceApi.readDroppedFile(path)
              if (totalBytes + dropped.size > MAX_TOTAL_BYTES) {
                toast.error(`Dropped files exceed the ${formatBytes(MAX_TOTAL_BYTES)} total limit.`)
                break
              }
              totalBytes += dropped.size
              const binary = atob(dropped.data_base64)
              const bytes = new Uint8Array(binary.length)
              for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
              files.push(new File([bytes], dropped.name, { type: mimeForExtension(dropped.name) }))
            } catch (error) {
              toast.error(errorMessage(error))
            }
          }
          if (payload.paths.length > MAX_FILES_PER_MESSAGE) {
            toast.error(`Only ${MAX_FILES_PER_MESSAGE} files can be sent at a time.`)
          }
          if (files.length) window.dispatchEvent(new CustomEvent('singai:native-file-drop', { detail: files }))
        })().catch((error) => toast.error(errorMessage(error)))
      }),
    ).then((stop) => {
      if (cancelled) void stop()
      else unlisten = stop
    }).catch((error) => console.error('Unable to register desktop file drop', error))
    return () => {
      cancelled = true
      if (unlisten) void unlisten()
    }
  }, [toast])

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

  const selectedPath = activeProject?.path
  const selectedProjectPath = useRef(selectedPath)
  const projectReady = useRef(Promise.resolve())
  useLayoutEffect(() => {
    selectedProjectPath.current = selectedPath
    if (!isDesktop()) return
    let cancelled = false
    setProject(null)
    projectReady.current = (async () => {
      if (selectedPath) {
        try {
          const ws = await workspaceApi.setWorkspace(selectedPath)
          if (!cancelled) setProject(ws)
        } catch {
          if (!cancelled) setProject(null)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [draftId, selectedPath])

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
      if (activeRef.current === cid) setProject(ws)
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

  const ensureConv = async (id: string, title: string) => {
    const existing = await convStore.getConversation(accountId, id)
    if (existing) return
    const now = Date.now()
    const proj = pendingProject
    const conversation: LocalConversation = {
      id,
      accountId,
      title,
      titleSource: 'fallback',
      projectGroup: newProjectGroup || undefined,
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      ...(proj ? { projectPath: proj.path, projectName: proj.name } : {}),
    }
    await convStore.putConversation(accountId, conversation)
    // Keep the draft's folder selected while the sidebar list refreshes.
    if (proj && selectedDraft.current === id) {
      setConversations((prev) => [conversation, ...prev.filter((c) => c.id !== id)])
      setPendingProject(null)
    }
  }

  const refreshList = async () => {
    const records = await convStore.listConversations(accountId, true)
    setConversations(records.filter((conversation) => conversation.deletedAt === undefined))
    setDeletedConversations(records.filter((conversation) => conversation.deletedAt !== undefined))
  }

  /** Called after Settings → Clear local data wiped this account's IndexedDB
   *  stores. Resets the in-memory chat state so the sidebar and open message
   *  list clear INSTANTLY — previously they stayed until a page reload. */
  const handleLocalDataCleared = useCallback(async () => {
    resetWorkspace()
    try {
      localStorage.removeItem(`singai:localactive:${accountId}`)
      localStorage.removeItem(`singai:lastvisited:${accountId}`)
      localStorage.removeItem(`singai:lastseen:${accountId}`)
      localStorage.removeItem(`singai:lastnudge:${accountId}`)
    } catch {
      /* storage unavailable */
    }
    for (const item of sessions.values()) item.dispose()
    sessions.clear()
    setConversations([])
    setDeletedConversations([])
    setLastDeleted(null)
    drafts.current.clear()
    setNewChatId(newId())
    setDraftPrompt('')
    setActiveId(null)
    setMessages([])
    setDocuments([])
    setWorkspaceOpen(false)
    setPreviewingDoc(null)
    setEditingDoc(null)
    setTaskPlan(undefined)
    setLightbox(null)
    messageViewCache.clear(accountId)
  }, [accountId, sessions, setMessages, resetWorkspace])

  /** Re-read the live task plan for the active conversation from IndexedDB. */
  const refreshPlan = async (convId: string | null) => {
    if (!convId) {
      setTaskPlan(undefined)
      return
    }
    const p = await taskPlanStore.latestPlan(accountId, convId).catch(() => undefined)
    if (activeRef.current === convId) setTaskPlan(p)
  }

  // Load the active conversation's task plan on switch; restore after refresh.
  useEffect(() => {
    void refreshPlan(activeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, activeId, taskPlanRefresh])

  const handleDeleted = async (id: string | number) => {
    const cid = String(id)
    // Retain the full local record so Trash and Undo can recover it.
    if (sessions.get(cid)?.retained) throw new Error('Wait for generation to finish or stop it before deleting this chat.')
    await convStore.setDeleted(accountId, cid, true)
    setLastDeleted(cid)
    messageViewCache.invalidate(accountId, cid)
    drafts.current.delete(cid)
    if (activeRef.current === cid) {
      setNewChatId(newId())
      setActiveId(null)
      setMessages([])
      setDocuments([])
      setTaskPlan(undefined)
      setPreviewingDoc(null)
      setEditingDoc(null)
    }
    await refreshList()
  }

  const restoreDeleted = async (id: string | number) => {
    const cid = String(id)
    await convStore.setDeleted(accountId, cid, false)
    await refreshList()
    setLastDeleted(null)
    setActiveId(cid)
    toast.success('Conversation restored')
  }

  const restoreTranscript = async (id: string) => {
    const cid = activeRef.current
    if (!cid || streaming || preparing.current || turnConvRef.current) return
    preparing.current = true
    setPreparingChat(true)
    try {
      await turnFinalizationRef.current
      if (activeRef.current !== cid) return
      await msgStore.restoreMessageVersion(accountId, cid, id)
      messageViewCache.invalidate(accountId, cid)
      setHistoryRevision((value) => value + 1)
      toast.success('Messages restored')
    } finally {
      preparing.current = false
      setPreparingChat(false)
    }
  }

  const handleRenamed = async (id: string | number, title: string) => {
    const cid = String(id)
    await convStore.updateTitle(accountId, cid, title)
    setConversations((p) => p.map((c) => (c.id === cid ? { ...c, title } : c)))
  }

  const moveToProject = async (id: string, project: string) => {
    await convStore.updateConversation(accountId, id, (conversation) => { conversation.projectGroup = project || undefined })
    setConversations((prev) => prev.map((chat) => chat.id === id ? { ...chat, projectGroup: project || undefined } : chat))
    setLibrary(null)
  }

  const handlePinned = async (id: string | number, pinned: boolean) => {
    await convStore.setPinned(accountId, String(id), pinned)
    setConversations((p) => p.map((c) => (c.id === String(id) ? { ...c, pinned } : c)))
  }

  const handleArchived = async (id: string | number, archived: boolean) => {
    await convStore.setArchived(accountId, String(id), archived)
    if (archived && activeRef.current === String(id)) void newConversation()
    setConversations((p) => p.map((c) => (c.id === String(id) ? { ...c, archived } : c)))
  }

  // ----------------------------------------------------------------------
  // Sending a turn: save user message + media, build context, infer, stream.
  // ----------------------------------------------------------------------

  const sendMessage = async (content: string, level: string, variant?: string, attachments?: PendingAttachment[], steer = false) => {
    if (!navigator.onLine || run.disposed || updates.snapshot().phase === 'installing') return false
    if (run.state.streaming || run.preparing.current || run.state.queue.length || run.busy) {
      const input = { text: content.trim() || '[attachment]', level, variant, attachments }
      run.enqueue(input, item => sendIn(run.id, item.text, {
        submittedAt: Date.now(), thinkingLevel: item.level, autoVariant: item.variant, attachments: item.attachments,
      }), steer)
      if (steer && run.state.streaming) stop(true)
      return true
    }
    preparing.current = true
    setPreparingChat(true)
    setContinuityId(null)
    const submittedAt = Date.now()
    scroll.jumpToLatest()
    setPendingSubmission({ startedAt: submittedAt, conversationId: run.id, text: content.trim() || attachments?.[0]?.name || 'your attachment' })
    setAttachmentEmbedding(hasEmbeddableAttachment(attachments))
    try {
      await turnFinalizationRef.current
      if (run.disposed) return false
      return await startMessage(submittedAt, content, level, variant, attachments)
    } catch (error) {
      toast.error(errorMessage(error))
      return false
    } finally {
      preparing.current = false
      setPreparingChat(false)
      setPendingSubmission(null)
      setAttachmentEmbedding(false)
    }
  }

  const startMessage = async (submittedAt: number, content: string, level: string, variant?: string, attachments?: PendingAttachment[]) => {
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
    const convId = run.id
    if (activeId === null) {
      await ensureConv(convId, chatTitle(text, combined))
      if (run.disposed) return false
      if (selectedDraft.current === convId) {
        activeRef.current = convId
        setActiveId(convId)
      }
      // Show the new conversation in the sidebar IMMEDIATELY (titled from the
      // first message) instead of only after the turn completes. Otherwise a
      // user who switches chats mid-stream cannot navigate back to it.
      void refreshList().catch((error) => toast.error(errorMessage(error)))
    }
    lastEffortRef.current = level
    if (variant) lastVariantRef.current = variant
    return await sendIn(convId, text, { submittedAt, thinkingLevel: level, autoVariant: variant, attachments: combined })
  }

  const sendIn = async (
    convId: string,
    content: string,
    opts?: {
      submittedAt?: number
      appendUser?: boolean
      thinkingLevel?: string
      autoVariant?: string
      attachments?: PendingAttachment[]
      /** Continue an existing partial response: reuse ITS assistant message id and
       *  pre-seed the accumulated content so this turn EXTENDS the same bubble. */
      continuePartial?: { assistantId: string; priorContent: string }
    },
  ) => {
    if (run.disposed || convId !== run.id || run.state.streaming || turnConvRef.current || !navigator.onLine || updates.snapshot().phase === 'installing') return false
    if (opts?.thinkingLevel) lastEffortRef.current = opts.thinkingLevel
    if (opts?.autoVariant) lastVariantRef.current = opts.autoVariant
    // The foreground response always has priority over optional bookkeeping.
    organizer.current?.abort()
    turnConvRef.current = convId
    // This turn will write to the conversation; drop any stale cached list so a
    // later switch-back reloads the real (newer) state instead of the snapshot.
    messageViewCache.invalidate(accountId, convId)
    enableLocalToolBridge(
      accountId,
      convId,
      handlePlanChanged,
      (contract) => {
        if (streamTargetRef.current !== null) executionContractRef.current = contract
      },
      () => allowMemory.current,
      content,
    )
    const streamId = newId()
    // Queued sends can outlive the render that captured the original folder.
    const projectPath = isDesktop() && selectedDraft.current === convId ? selectedProjectPath.current : undefined
    const ownsProject = () => !run.disposed && streamTargetRef.current === streamId &&
      selectedDraft.current === convId && selectedProjectPath.current === projectPath && currentWorkspace()?.path === projectPath
    // Project intelligence (desktop only): route project-tool requests through
    // the same local tool bridge so the model's calls execute against the
    // opened project. Registered per-turn alongside the local-data tools.
    if (isDesktop()) {
      // SSE owns row identity/status; bridge results enrich that SAME row rather
      // than fabricating a duplicate successful "Editing file" entry.
      beginAgentRun(accountId, convId)
      setProjectSettleListener(null)
      setAgentSettleListener(null)
      const enrich = (toolId: string, args: Record<string, unknown>, result: Record<string, unknown>, toolCallId?: string) => {
        if (streamTargetRef.current !== streamId) return
        const expectedLabel = toolNarrative(toolId, args)
        const row =
          (toolCallId ? activityTrace.current.items.find((a) => a.id === `tool-${toolCallId}`) : undefined) ??
          [...activityTrace.current.items].reverse().find((a) => a.status === 'active' && a.id.startsWith('tool-') && a.label === expectedLabel) ??
          [...activityTrace.current.items].reverse().find((a) => a.status === 'active' && a.id.startsWith('tool-'))
        if (!row) return
        const presentation = toolPresentation(toolId, args, result)
        pushActivity({ ...row, ...presentation, changeId: typeof result.change_id === 'string' ? result.change_id : undefined })
      }
      setAgentResultListener(({ tool_call_id, tool_id, args, result }) => enrich(tool_id, args, result, tool_call_id))
      setProjectResultListener((toolId, args, result, toolCallId) => enrich(toolId, args, result, toolCallId))
      enableProjectToolBridge(undefined, projectPath, ownsProject)
      enableAgentToolBridge(undefined, projectPath, ownsProject)
      enableMcpToolBridge(ownsProject)
      // Install the approval resolver: a window.confirm fallback (a polished
      // modal can replace it later; confirm is reliable and blocking).
      setApprovalResolver(async ({ kind, title, detail }) =>
        window.confirm(
          `${kind === 'mcp' ? 'Allow MCP request' : kind === 'command' ? 'Run command' : 'Allow edit'}?\n\n${title}${detail ? `\n\n${detail}` : ''}`,
        ),
      )
    }
    // Capture this handler chain before the first await. Registering another
    // conversation later cannot redirect a local tool request into that chat.
    const handler = getLocalToolHandler()
    // A local tool can still be finishing after its stream was stopped.
    const toolHandler: typeof handler = handler && (async request => {
      runningTools.current++
      try { return await handler(request) }
      finally { runningTools.current-- }
    })
    if (activeRef.current === convId) scroll.jumpToLatest()
    const appendUser = opts?.appendUser ?? true
    // Follow-up turns inherit the user's selected effort (never silently Medium).
    const thinkingLevel = opts?.thinkingLevel ?? lastEffortRef.current
    const autoVariant = opts?.autoVariant ?? lastVariantRef.current
    const attachments = opts?.attachments
    const continuePartial = opts?.continuePartial

    if (activeRef.current === convId) setError(null)
    if (activeRef.current === convId) haptic('send')
    setStreaming(true)
    userCancelledRef.current = false
    lastEventAtRef.current = Date.now()

    // Reset the per-turn activity trace.
    activityTrace.current = emptyTrace()
    setActivityGroups([])
    const initialSegments = appendText([], continuePartial?.priorContent ?? '')
    turnSegmentsRef.current = initialSegments
    setTurnSegments(initialSegments)
    const contextStartedAt = opts?.submittedAt ?? Date.now()
    const artifactWrite = watchArtifactWrites(contextStartedAt)
    pushActivity({ id: 'context-prep', kind: 'context', label: 'Preparing conversation context', status: 'active', startedAt: contextStartedAt })
    thinkingPhaseRef.current = null
    thinkingPhaseSeq.current = 0
    // Reset any previous execution contract result from a prior turn.
    executionContractRef.current = null
    planToolsTouchedRef.current = false
    // The per-turn dev-stats panel is cleared when a new turn starts so stale
    // numbers from the previous turn never linger while the new turn runs.
    setDevStats(null)
    setIncompleteExecution(null)

    // Stable ids: user message + assistant message are distinct.
    const userMsgId = newId()
    // Continuation reuses the prior partial assistant message's id/row so the
    // appended text lands in the same bubble and the same IndexedDB message.
    const assistantId = continuePartial?.assistantId ?? newId()
    streamingAssistantId.current = assistantId
    activityOwnerRef.current = assistantId
    streamTargetRef.current = streamId
    const preparation = new AbortController()
    turnFlushRef.current = null
    stopRef.current = () => preparation.abort()

    try {
    // Content-free latency instrumentation (runtime; no monitoring framework, no
    // prompts/contents/credentials logged). Captures submit→first-event→delta
    // timing, SSE tool counts, flush duration, and whether finalization ran more
    // than once, correlated by a turn-scoped id. Declared early (before context
    // prep) so it can timestamp submit→context-prep too.
    const turnId = assistantId
    const trace = devMode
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
      if (preparation.signal.aborted || streamTargetRef.current !== streamId) return
      const next = [
          ...run.state.messages.filter((message) => message.conversationId === convId),
          {
            ...userMsg,
            images: userImgs.length ? userImgs : undefined,
            attachments: userFiles.length ? userFiles : undefined,
          },
          { ...blankAssistant(assistantId, convId), pending: true, streaming: true },
        ]
      setMessages(next)
      setPendingSubmission(null)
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

    // Prepare the current request against the model budget. This may await a
    // cancellable handoff instead of sending an already oversized history.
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
    // Read independent tool state while preparing the conversation history.
    const [build, toolContext, projectHeader] = await Promise.all([
      prepareContextForTurn(accountId, convId, content, selectedModel, {
        keepRecentWindow: 14, excludeMessageId: excludeId, signal: preparation.signal,
      }),
      conversationToolContext(accountId, convId),
      projectPath ? projectReady.current.then(() => {
        const workspace = currentWorkspace()
        return workspace && projectContextLines(workspace, ownsProject)
      }) : null,
      initializeMcp(),
    ])
    if (preparation.signal.aborted || streamTargetRef.current !== streamId) return
    const context = build.context.map((c) => ({ role: c.role, content: c.content }))
    context.unshift({ role: toolContext.role, content: toolContext.content })
    if (isDesktop()) {
      const mcp = mcpContextLines()
      if (mcp) context.unshift(mcp)
    }
    pushActivity({ id: 'context-prep', kind: 'context', label: 'Conversation context ready', detail: toolContext.detail, status: 'completed', startedAt: contextStartedAt, endedAt: Date.now() })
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

    const priorContent = continuePartial?.priorContent ?? ''
    const previousAssistant = continuePartial ? await msgStore.getMessage(accountId, assistantId) : undefined
    // A delayed final flush must not move this answer AFTER the next user turn.
    const assistantCreatedAt = previousAssistant?.createdAt ?? Date.now()
    if (preparation.signal.aborted || streamTargetRef.current !== streamId) return
    let assistantContent = priorContent
    let thinkingChars = 0
    let turnPassCount = 0
    const outputMediaIds = [...(previousAssistant?.outputMediaIds ?? [])]
    let mediaWrites = Promise.resolve()
    let receivedOutputImage = false
    let hasTurnImage = (forwardedAttachments ?? []).some((a) => a.mime.startsWith('image/'))

    // ---- Streaming optimizations -----------------------------------------
    // Coalesce React UI updates (~64ms) and IndexedDB persistence (~500ms,
    // single in-flight, order-preserving) so a burst of deltas doesn't do a full
    // render + write per token. `assistantContent` (a `let` in this scope) is the
    // single source of truth; the throttled UI run reads the LATEST value, and
    // the coalesced writer only ever persists the newest snapshot.
    // Dev-only, content-free counters (never logs contents).
    let deltas = 0
    let uiUpdates = 0
    let persistWrites = 0
    let persistMsTotal = 0

    // Build the persisted turn trace (public summaries + activity rows) so a reload can
    // show the full working narrative, not just the final answer. Bounded so a
    // long turn never bloats the stored row.
    const buildTrace = (): import('../lib/storage/interface').LocalMessage['trace'] => {
      const liveMsg = run.state.messages.find((m) => m.id === assistantId)
      const commentary = precedingCommentary(turnSegmentsRef.current, assistantContent)
      let summaryBudget = 20_000
      const publicSummary = (text?: string) => {
        if (!text || summaryBudget <= 0) return undefined
        const summary = text.slice(-summaryBudget)
        summaryBudget -= summary.length
        return summary
      }
      const thinkingTitle = liveMsg?.thinkingTitle
      const activities = activityTrace.current.items
        .filter(a => a.kind !== 'request' && !(a.kind === 'thinking' && a.status === 'completed' && !a.text?.trim()))
        .slice(0, 200)
        .map((a) => ({
          id: a.id,
          kind: a.kind,
          label: a.label,
          modelLabel: a.modelLabel,
          summary: a.kind === 'thinking' ? publicSummary(a.text) : undefined,
          detail: a.detail,
          status: a.status,
          // Bound tool output so a huge result never bloats the row.
          output: typeof a.output === 'string' ? a.output.slice(0, 4000) : undefined,
          startedAt: a.startedAt,
          endedAt: a.endedAt,
        }))
      if (!thinkingTitle && activities.length === 0) return undefined
      return { commentary, thinkingTitle, activities, elapsedMs: Math.max(0, Date.now() - contextStartedAt) }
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
          createdAt: assistantCreatedAt,
          // Persist an in-flight marker with every streaming write so a refresh
          // mid-stream can detect the interrupted turn and offer Continue.
          generation: { pending: true },
          outputMediaIds: outputMediaIds.length ? [...outputMediaIds] : undefined,
        })
        if (trace) {
          persistMsTotal += performance.now() - t0
          persistWrites += 1
        }
      },
      500,
    )
    const uiThrottle = createLatestThrottle(64)
    // Publish a single snapshot per burst. A phase boundary drains the
    // previous burst synchronously so a timer cannot revive an old tool or
    // swallow the last lines on Stop. The buffers belong to this turn only.
    let pendingText = ''
    let pendingThinking = ''
    let textDirty = false
    const toolDrafts = trackToolDrafts(applySegments, () => streamTargetRef.current === streamId)
    const applyAssistantUI = () => {
      if (!textDirty && !pendingThinking) return
      if (trace) uiUpdates += 1
      const thinking = !!pendingThinking && !!thinkingPhaseRef.current
      if (thinking) {
        const id = thinkingPhaseRef.current!
        const prev = activityTrace.current.items.find(a => a.id === id)
        pushActivity({ id, kind: 'thinking', label: 'Thinking', status: 'active',
          startedAt: prev?.startedAt ?? Date.now(), text: (prev?.text ?? '') + pendingThinking })
        applySegments(s => appendThinking(s, id, pendingThinking, Date.now()))
      }
      if (pendingText) applySegments(s => appendText(s, pendingText))
      setMessages(prev => prev.map(m => m.id === assistantId
        ? { ...m, content: assistantContent, streaming: true, pending: false,
            thinkingActive: thinking, thinkingTitle: undefined }
        : m))
      pendingThinking = pendingText = ''
      textDirty = false
    }
    const flushUI = () => {
      uiThrottle.stop()
      applyAssistantUI()
      toolDrafts.clear()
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
    // All non-success terminals must drain queued pending:true writes BEFORE
    // saving pending:false. Snapshot trace/content now; another turn may start
    // while IndexedDB finishes this one.
    let terminalSave: Promise<void> | undefined
    const saveTerminalAssistant = (generation: NonNullable<LocalMessage['generation']>, stopped = false) => {
      if (terminalSave) return terminalSave
      uiThrottle.stop()
      const content = assistantContent
      // For a partial turn, content already includes any prose preceding tools.
      // Reconcile before storing so expanding history cannot repeat that prose.
      if (content) applySegments(s => reconcileTextSegments(s, content))
      const trace = buildTrace()
      if (stopped && trace) trace.stopped = true
      setMessages(prev => prev.map(m => m.id === assistantId ? { ...m, trace } : m))
      terminalSave = (async () => {
        await flushAssistantNow()
        await mediaWrites
        const saved = await msgStore.getMessage(accountId, assistantId)
        await msgStore.putMessage(accountId, {
          ...saved, id: assistantId, accountId, conversationId: convId,
          role: 'assistant', content, createdAt: assistantCreatedAt,
          generation, trace, outputMediaIds: outputMediaIds.length ? [...outputMediaIds] : undefined,
        })
        persist.dispose()
      })().catch((error) => { run.pause(); toast.error(`Could not save the response locally: ${errorMessage(error)}`) })
      turnFinalizationRef.current = terminalSave
      void terminalSave.then(() => metaApi.limits()).then(setLimits).catch(() => undefined)
      return terminalSave
    }
    // Page hiding flushes an in-flight snapshot; Stop uses the terminal saver.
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

    const memories = personalized && allowMemory.current
      ? await memoryContext(accountId, content).catch(() => []) : []
    if (preparation.signal.aborted || streamTargetRef.current !== streamId || run.disposed) return
    if (projectHeader && ownsProject()) {
      // Keep the snapshot next to this turn. inferChat removes the exact
      // trailing copy of the user message before the server appends it.
      const last = context.at(-1)
      const beforeRequest = last?.role === 'user' && last.content === content
      context.splice(context.length - Number(beforeRequest), 0, projectHeader)
    }
    const cancelFn = inferChat(
      convId,
      model,
      content,
      context,
      (u) => {
        if (streamTargetRef.current !== streamId) return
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
        if (u.type === 'pass_rate') {
          setMessages(prev => prev.map(m => m.id === assistantId ? { ...m, passRate: u.tokensPerSecond } : m))
          return
        }
        if (u.type === 'heartbeat') {
          // Keep-alive only: do not reset `lastEventAtRef` so silence detection still
          // keeps the live status accurate during long provider passes.
          return
        }
        lastEventAtRef.current = Date.now()
        if ((textDirty && u.type !== 'delta') || (pendingThinking && u.type !== 'thinking')) {
          uiThrottle.stop()
          applyAssistantUI()
        }
        if (u.type === 'thinking_start') {
          settleStageRows()
          if (!thinkingPhaseRef.current) {
            const id = `thinking-${++thinkingPhaseSeq.current}`
            thinkingPhaseRef.current = id
            const startedAt = Date.now()
            pushActivity({ id, kind: 'thinking', label: 'Thinking', status: 'active', startedAt })
            applySegments(s => appendThinking(s, id, '', startedAt))
          }
          return
        }
        if (u.type === 'tool_progress' && u.progress) {
          if (u.progress.name === 'activate_capabilities') return
          if (!u.progress.cancelled) {
            settleStageRows()
            if (thinkingPhaseRef.current) {
              const phase = thinkingPhaseRef.current
              settleActivity(phase, 'completed')
              applySegments(s => settleThinking(s, phase, 'completed'))
              thinkingPhaseRef.current = null
            }
          }
          if (toolDrafts.record(u.progress)) {
            setMessages(prev => prev.map(m => m.id === assistantId ? { ...m, pending: false, streaming: true, thinkingActive: false, thinkingTitle: undefined } : m))
          }
          return
        }
        // A tool handoff consumes only its own row. Pass metadata and interleaved
        // text can arrive while other calls are still collecting arguments.
        if (u.type === 'done' || u.type === 'answer_reset' || u.type === 'reconnecting' || u.type === 'error') toolDrafts.clear()
        if (u.type === 'answer_reset') {
          // A reset supersedes this request's output, never the saved answer
          // that a continuation is extending. Clear this separate progress banner too.
          setReconnectNotice(null)
          assistantContent = priorContent
          textDirty = true
          applySegments((s) => continuePartial
            ? appendText(s.filter(segment => segment.kind !== 'text'), priorContent)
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
          pendingText += rawDelta
          textDirty = true
          if (trace) deltas += 1
          // Streamlined UI: the streamed text itself IS the progress; no separate
          // "Generating your answer · N chars" line (reads as noise).
          // Persist coalesced (~500ms, latest-wins) and update UI coalesced
          // (~64ms) — never a full write + render per token.
          persist.schedule(assistantContent)
          uiThrottle.schedule(applyAssistantUI)
        } else if (u.type === 'thinking') {
          // A provider-designated public summary can be shown in the active phase.
          // Each reasoning PHASE gets its own line, so a second thinking phase
          // after a tool call appears as a new "Thinking" entry instead of
          // overwriting the first one (Copilot-style narrative).
          thinkingChars += (u.text ?? '').length
          // Reasoning resumed: the "Continuing the work" / review stage is over.
          settleStageRows()
          const first = !thinkingPhaseRef.current
          if (first) thinkingPhaseRef.current = `thinking-${++thinkingPhaseSeq.current}`
          pendingThinking += u.text ?? ''
          // A start signal may have opened an empty phase long before the first
          // public words. Publish that first update and each new checkpoint now.
          const phase = turnSegmentsRef.current.at(-1)
          if (first || (phase?.kind === 'thinking' && phase.text.length < 32 && emptyThinking(phase)) || pendingThinking.includes('\n\n')) {
            uiThrottle.stop()
            applyAssistantUI()
          } else uiThrottle.schedule(applyAssistantUI)
        } else if (u.type === 'activity' && u.activity) {
          if (['Continuing the work', 'Verifying the answer', 'Reviewing the answer'].includes(u.activity) && thinkingPhaseRef.current) {
            const phase = thinkingPhaseRef.current
            settleActivity(phase, 'completed')
            applySegments((s) => settleThinking(s, phase, 'completed'))
            thinkingPhaseRef.current = null
          }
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
            // active label follows the latest operation.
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
          // Delegation starts as a normal tool event, before the first live agent update.
          const activityId = tool.subagent || tool.name === 'delegate_to_agent'
            ? `subagent-${tool.subagent?.call_id ?? tool.id}` : `tool-${tool.id}`
          const previousTool = activityTrace.current.items.find(a => a.id === activityId)
          const draft = previousTool ? undefined : toolDrafts.take(tool, activityId, contextStartedAt)
          const isImageTool = tool.name === 'generate_image' || tool.name === 'image_edit' || tool.name === 'generate_image_variation'
          if (tool.subagent) {
            // Subagent work belongs in the same narrative as tools. Keep one
            // stable line per call so retries and parallel agents remain legible.
            const sub = tool.subagent!
            const isTerminal = sub.status === 'completed' || sub.status === 'failed' || sub.status === 'timed_out'
            pushActivity({
              id: activityId,
              kind: 'subagent',
              label: sub.role || 'Agent task',
              detail: sub.tool_call && sub.tool_call.status !== 'cancelled'
                ? [toolPresentation(sub.tool_call.name, subToolArguments(sub.tool_call.arguments)).label, lineCount(sub.tool_call.lines)].filter(Boolean).join(' · ')
                : sub.message,
              modelLabel: models.find(item => item.full_id === model)?.display_name,
              subagentCallId: sub.call_id,
              output: sub.output,
              status: sub.status === 'cancelled' ? 'cancelled' : sub.status === 'queued' ? 'queued' : isTerminal ? (sub.status === 'completed' ? 'completed' : 'failed') : 'active',
              startedAt: draft?.startedAt ?? Date.now(),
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
                          feed: appendSubagentFeed(m.subagents?.[sub.call_id]?.feed, sub, Date.now()),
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
          const docTools = ['create_document', 'read_document', 'edit_document', 'create_artifact', 'read_artifact', 'edit_artifact', 'list_artifact_sections', 'view_artifact_section', 'edit_artifact_section']
          const localDataTools = ['personal_memory', 'conversation_search', 'historical_message_retrieval', 'create_task_plan', 'get_task_plan', 'update_task', 'complete_task', 'revise_task_plan', 'cancel_task_plan', 'begin_task_execution', ...docTools]
          const kind = localDataTools.includes(tool.name) ? 'local' : 'tool'
          // Open a real, freshly saved artifact once. Reads, unsuccessful writes and
          // background chats never steal the user's current workspace.
          const written = artifactWrite(tool)
          if (written) {
            markWorkspace(convId, 'artifacts')
            void refreshDocs(convId, previewingDoc ? undefined : written)
          }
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
          const presentation = toolPresentation(tool.name, tool.args, tool.status === 'start' ? undefined : rawOut)
          pushActivity({
            id: activityId,
            kind,
            label: presentation.label === toolNarrative(tool.name)
              ? previousTool?.label ?? draft?.label ?? presentation.label : presentation.label,
            // Keep the bridge's source-window detail and readable output; the
            // terminal SSE must not replace it with a generic name/JSON dump.
            detail: tool.status === 'error'
              ? (tool.name === 'run_command'
                ? presentation.detail ?? commandErrorPreview(previousTool?.output ?? presentation.output ?? '')
                : rawOut ? toolErrorDetail(tool.name, rawOut) : 'failed')
              : presentation.detail ?? previousTool?.detail ?? draft?.detail,
            output: previousTool?.output ?? presentation.output,
            status: tool.status === 'start' ? 'active' : tool.status === 'error' ? 'failed' : 'completed',
            startedAt: draft?.startedAt ?? Date.now(),
          })
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== assistantId) return m
              const activity = m.toolActivity ? [...m.toolActivity] : []
              const idx = activity.findIndex(t => t.id === tool.id)
              if (idx !== -1) activity[idx] = tool
              else activity.push(tool)
              return { ...m, toolActivity: activity, imaging: isImageTool && tool.status === 'start', streaming: true, pending: false }
            }),
          )
        } else if (u.type === 'image' && u.image) {
          const dataUrl = u.image
          const kind = hasTurnImage ? 'edited' : 'generated'
          hasTurnImage = true
          receivedOutputImage = true
          setMessages(prev => prev.map(m => {
            if (m.id !== assistantId) return m
            const outputImages = [...(m.outputImages ?? []), dataUrl]
            return { ...m, outputImages, imageLabels: buildLabels(outputImages.length), imaging: false, streaming: true, pending: false }
          }))
          // Keep I/O out of React updaters. Serialize versions so a fast second
          // edit links to the first one, even when the terminal event is immediate.
          mediaWrites = mediaWrites.then(async () => {
            const mime = dataUrl.startsWith('data:') ? dataUrl.split(';')[0].slice(5) : 'image/png'
            const parent = outputMediaIds.at(-1) ?? await currentWorkingId(accountId, convId)
            const mediaId = await saveMediaContext(accountId, convId, assistantId, {
              blob: dataUrlToBlob(dataUrl, mime), name: `${kind}-${Date.now()}.${mime.split('/')[1] || 'png'}`,
              mime, source: kind, parentMediaId: parent, opPrompt: content,
            })
            outputMediaIds.push(mediaId)
            setMessages(prev => prev.map(m => m.id === assistantId ? { ...m, outputMediaIds: [...outputMediaIds] } : m))
          }).catch(error => toast.error(`Could not save the image locally: ${errorMessage(error)}`))
        } else if (u.type === 'ask_user' && u.askUser) {
          // The assistant asked the user a genuine question. Show it and persist a
          // PendingQuestion so it survives refresh; do NOT guess an answer.
          const q = u.askUser
          // Keep this turn live while the real user answers. Serialize question
          // persistence with answer consumption so a fast answer cannot resurrect it.
          const stored = (async () => {
            // A question may be the very first event, before any assistant text is saved.
            await flushAssistantNow()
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
                    if (activeRef.current === convId) setTaskPlan(upd.plan)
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
          })().catch(() => { toast.error('Could not save the pending question locally.') })
          liveQuestionsRef.current.set(q.pending_id, { requestId: q.request_id, stored })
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
                    content: m.content,
                    streaming: q.request_id != null,
                    pending: false,
                    thinkingActive: false,
                  }
                : m,
            ),
          )
        } else if (u.type === 'reconnecting') {
          // A network blip mid-generation: keep the partial content and the
          // streaming state alive (non-terminal). The UI shows a banner; if the
          // connection truly dropped, a terminal error follows and preserves the
          // partial answer for Continue.
          setReconnectNotice(u.status ?? 'Connection lost — reconnecting…')
        } else if (u.type === 'error') {
          if (activeRef.current === convId) haptic('error')
          // A terminal backend error (provider failure, insufficient credit, …).
          setReconnectNotice(null)
          // Surface the backend's explanation instead of a generic failure, and
          // settle the turn so no spinner is left running.
          run.pause()
          setStreaming(false)
          turnConvRef.current = null
          streamingAssistantId.current = null
          streamTargetRef.current = null
          stopRef.current = null
          uiThrottle.stop()
          turnFlushRef.current = null
          settleCurrentActivity('failed')
          settleActivity('req', 'failed')
          const msg = u.message || 'The assistant could not complete this response. Please try again.'
          void saveTerminalAssistant({ pending: false, truncated: !!assistantContent.trim(), incompleteReason: 'incomplete', failed: true, errorMessage: msg, errorCode: u.status })
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? { ...m, content: assistantContent, streaming: false, pending: false, failed: true, outputTruncated: !!assistantContent.trim(), incompleteReason: 'incomplete', errorMessage: msg, errorCode: u.status }
                : m,
            ),
          )
          return
        } else if (u.type === 'done') {
          const mediaOnly = receivedOutputImage && u.status === 'empty'
          if (activeRef.current === convId && u.status === 'paused') haptic('send')
          if (u.status && u.status !== 'success' && u.status !== 'completed' && !mediaOnly) run.pause()
          setStreaming(false)
          setReconnectNotice(null)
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
            stopRef.current = null
            // A paused legacy turn resumes via its pending question, not a stale
            // streaming marker. Drain every streaming write before clearing it.
            void saveTerminalAssistant({ pending: false, truncated: false })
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
          const ok = mediaOnly || u.status === undefined || u.status === 'success' || u.status === 'completed'
          if (ok && activeRef.current === convId) haptic('success')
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
            turnFlushRef.current = null
            void saveTerminalAssistant({ pending: false, truncated: true, incompleteReason: 'thinking_only' })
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
          if (!receivedOutputImage && (u.status === 'empty' || (ok && (u.content ?? '').trim().length === 0 && assistantContent.trim().length === 0 && !ranToolWork))) {
            run.pause()
            settleCurrentActivity('completed')
            uiThrottle.stop()
            turnFlushRef.current = null
            void saveTerminalAssistant({ pending: false, truncated: !!continuePartial, incompleteReason: continuePartial ? 'incomplete' : undefined })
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
              turnFlushRef.current = null
              void saveTerminalAssistant({ pending: false, truncated: false }, true)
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
            turnFlushRef.current = null
            void saveTerminalAssistant({ pending: false, truncated: !!assistantContent.trim(), incompleteReason: 'incomplete', failed: true, errorMessage: u.reason, errorCode: u.status })
            setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, content: assistantContent, streaming: false, pending: false, failed: true, outputTruncated: !!assistantContent.trim(), incompleteReason: 'incomplete', errorMessage: u.reason, errorCode: u.status } : m)))
            return
          }
          // `done.content` contains only this inference request's output.
          const finalContent = u.content === undefined ? assistantContent : priorContent + u.content
          assistantContent = finalContent
          // The backend's answer is the LAST pass that wrote text, so the live
          // transcript may hold a superseded restatement. Reconcile it to the final
          // answer: drop restated text, keep distinct narration, end with the answer.
          applySegments((s) => reconcileTextSegments(s, finalContent))
          // Only protocol metadata can mark output interrupted. Neither wording
          // nor task state may veto the endpoint's clean stop or rewrite its text.
          const deliveredText = finalContent
          if (u.input_tokens != null) {
            setContextInfo((prev) => prev ? { ...prev, used: u.input_tokens!, approximate: u.input_usage_source !== 'provider' } : prev)
          }
          const interruptedReason = interruptionReason(u.finish_reason)
          if (trace) {
            trace.finalStatus = String(u.status ?? 'success')
            trace.finishReason = String(u.finish_reason ?? 'stop')
            trace.reasoningTokens = u.reasoning_tokens
            trace.outputLen = finalContent.length
          }
          // The answer is done; everything else settles to completed.
          settleActivity('thinking', 'completed')
          settleCurrentActivity('completed') // any remaining active tool/req → done
          if (interruptedReason) run.pause()
          const finishedTrace = buildTrace()
          // Streamlined UI: no "Saving your response" stage — persistence is
          // instant from the user's point of view and the answer is already on
          // screen. (The save still happens; it just isn't announced.)
          // Stop the throttler; the final UI update below is the canonical end state.
          uiThrottle.stop()
          turnFlushRef.current = null
          turnFinalizationRef.current = (async () => {
            const now = Date.now()
            // Flush the EXACT final content (coalesced, single in-flight). Skip a
            // redundant write when the newest snapshot already equals it.
            // flushAssistantNow records its own flush duration/call in the trace.
            await flushAssistantNow()
            await mediaWrites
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
                model,
                outputMediaIds: outputMediaIds.length ? [...outputMediaIds] : undefined,
                inputTokens: u.input_tokens,
                outputTokens: u.output_tokens,
                usageSource: u.input_usage_source,
                createdAt: assistantCreatedAt,
                generation: {
                  pending: false,
                  truncated: interruptedReason != null,
                  incompleteReason: interruptedReason,
                },
                // Persist the full working narrative (reasoning + tool/subagent rows)
                // so a reload shows how the answer was produced, not just the answer.
                trace: finishedTrace,
              })
            } catch (error) {
              run.pause()
              toast.error(`Could not save the completed response: ${errorMessage(error)}`)
            }
            // Update local conversation title/metadata.
            await convStore.updateConversation(accountId, convId, (conversation) => {
              if (conversation.titleSource !== 'manual' && (!conversation.title || conversation.title === 'New conversation')) conversation.title = chatTitle(content, attachments)
              conversation.updatedAt = now
            })
            await refreshList()
            if (!run.disposed && !run.state.queue.length && ok && !interruptedReason && appendUser && !continuePartial && typeof user?.personalization_enabled === 'boolean') {
              const background = new AbortController()
              organizer.current = background
              void organizeTurn({
                accountId, conversationId: convId, userId: userMsgId, assistantId,
                text: content, answer: deliveredText, personalize: personalized,
                signal: background.signal,
              }).then(async renamed => {
                if (renamed) await refreshList()
              }).catch(() => { /* Keep the immediate title on failure. */ }).finally(() => { if (organizer.current === background) organizer.current = null })
            }
            void metaApi.limits().then(setLimits).catch(() => undefined)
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
            if (trace && deltas > 0) {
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
          })().catch((error) => { run.pause(); toast.error(errorMessage(error)) })
          // Persisted flags and visible state use the same protocol metadata.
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
                    trace: finishedTrace,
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
        // A late abort/error from an older turn must not clear a newer turn.
        if (streamTargetRef.current !== streamId) return
        flushUI()
        setReconnectNotice(null)
        run.pause()
        setStreaming(false)
        turnConvRef.current = null
        streamingAssistantId.current = null
        streamTargetRef.current = null
        stopRef.current = null
        turnFlushRef.current = null
        if (userCancelledRef.current) {
          userCancelledRef.current = false
          // User deliberately stopped → cancel, never failed/truncated.
          settleCurrentActivity('cancelled')
          settleActivity('req', 'cancelled')
          void saveTerminalAssistant({ pending: false, truncated: false }, true)
          setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, streaming: false, pending: false } : m)))
          return
        }
        // A genuine stream error → clear all actives to failed (no stale spinners).
        settleCurrentActivity('failed')
        settleActivity('req', 'failed')
        const msg = errorMessage(err)
        void saveTerminalAssistant({ pending: false, truncated: !!assistantContent.trim(), incompleteReason: 'incomplete', failed: true, errorMessage: msg, errorCode: err instanceof ApiError ? err.code : 'network_error' })
        setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, content: assistantContent, streaming: false, pending: false, failed: true, outputTruncated: !!assistantContent.trim(), incompleteReason: 'incomplete', errorMessage: msg, errorCode: err instanceof ApiError ? err.code : 'network_error' } : m)))
      },
      { toolHandler, account_id: user?.id, memories: allowMemory.current ? memories : undefined, thinking_level: thinkingLevel, auto_variant: autoVariant, attachments: forwardedAttachments, workspace_agent_mode: isDesktop() ? getAgentMode() : undefined },
    )

    stopRef.current = () => {
      preparation.abort()
      flushUI()
      settleCurrentActivity('cancelled')
      turnFlushRef.current = null
      void saveTerminalAssistant({ pending: false, truncated: false }, true)
      cancelFn()
    }
    if (activeRef.current === convId) scroll.jumpToLatest()
    return true
    } catch (error) {
      if (streamTargetRef.current !== streamId) return
      stopRef.current = null
      turnConvRef.current = null
      streamingAssistantId.current = null
      streamTargetRef.current = null
      run.pause()
      setStreaming(false)
      if (!preparation.signal.aborted) {
        const message = errorMessage(error)
        setMessages((prev) => prev.map((m) => String(m.id) === assistantId ? { ...m, errorMessage: message, errorCode: error instanceof ApiError ? error.code : undefined } : m))
      }
      setMessages((prev) => prev.map((m) => String(m.id) === assistantId
        ? { ...m, streaming: false, pending: false, failed: !preparation.signal.aborted } : m))
      return run.state.messages.some((message) => message.id === userMsgId)
    }
  }


  /** Only the explicit Skip action passes null. An empty reply is never a skip. */
  const handleAskUserAnswer = async (
    pendingId: string,
    conversationId: string,
    answerText: string | null,
  ) => {
    const answer = answerText === null ? null : answerText.trim()
    if (answer === '') return
    const result = answer === null ? { skipped: true, answer: null } : { answer }
    // Idempotency: prevent the same pending question from being answered twice
    // (double-submit / double-resume).
    if (answeringRef.current === pendingId) return
    answeringRef.current = pendingId
    try {
      const live = liveQuestionsRef.current.get(pendingId)
      await live?.stored
      // A stored question also survives refresh, when the old stream is gone.
      const pendingBefore = await pqStore.getPendingQuestion(accountId, pendingId)
      if (!pendingBefore || pendingBefore.conversationId !== conversationId) return
      let deliveredLive = false
      if (live?.requestId && turnConvRef.current === conversationId && stopRef.current) {
        deliveredLive = await postToolResult(live.requestId, result)
        if (!deliveredLive) {
          // An ambiguous delivery must not launch a duplicate inference turn.
          toast.error(answer === null ? 'Could not skip this question. Please try again.' : 'Could not deliver your answer. Please try again, or stop the request first.')
          return
        }
      }
      if (!deliveredLive && (streaming || turnConvRef.current || !navigator.onLine)) {
        toast.error('Reconnect and wait for the current response to finish before continuing.')
        return
      }
      // Keep the decision available to later turns and compaction, without creating a chat bubble.
      await msgStore.putMessage(accountId, {
        id: 'ans-' + pendingId, accountId, conversationId, role: 'tool',
        content: JSON.stringify({ question: pendingBefore.question, ...result }), createdAt: Date.now(),
      })
      messageViewCache.invalidate(accountId, conversationId)
      // If the question had paused a task, resume it to `in_progress` (exactly
      // once, guarded by answeringRef). Never restart a cancelled plan or re-open
      // a completed task; only a waiting_user/hard-stopped task transitions back.
      if (pendingBefore?.planId && pendingBefore?.taskId) {
        try {
          const plan = await taskPlanStore.getTaskPlan(accountId, pendingBefore.planId)
          const task = plan?.tasks.find((t) => t.id === pendingBefore.taskId)
          if (plan && task && (task.status === 'waiting_user' || task.status === 'queued')) {
            const upd = await taskEngine.updateTask(accountId, plan.id, task.id, 'in_progress')
            if (upd.ok && activeRef.current === conversationId) setTaskPlan(upd.plan)
          }
        } catch {
          /* non-fatal: not a task paused on this question */
        }
      }
      await pqStore.deletePendingQuestion(accountId, pendingId)
      liveQuestionsRef.current.delete(pendingId)
      // Clear the question only after the live answer is accepted (or when
      // recovering a disconnected turn from local storage).
      setMessages((prev) =>
        prev.map((m) =>
          m.id === `ask-${pendingId}` || String((m as { pendingQuestion?: { pendingId: string } }).pendingQuestion?.pendingId ?? '') === pendingId
            ? { ...m, pendingQuestion: undefined }
            : m,
        ),
      )
      if (!deliveredLive) {
        const paused = messages.find((m) => m.pendingQuestion?.pendingId === pendingId)
        const resume = answer === null
          ? 'The user skipped this question. Continue the original task without asking it again. Use a reasonable default for optional details. No approval was given.'
          : "Proceed with the original task using the user's answer above."
        await sendIn(conversationId, resume, {
          appendUser: false,
          continuePartial: paused ? { assistantId: paused.id, priorContent: paused.content } : undefined,
        })
      }
    } catch (error) {
      toast.error(errorMessage(error))
    } finally {
      answeringRef.current = null
    }
  }

  const stop = (steering = false) => {
    if (!steering) run.pause()
    turnConvRef.current = null
    userCancelledRef.current = true
    const pid = streamingAssistantId.current
    streamTargetRef.current = null
    stopRef.current?.()
    settleCurrentActivity('cancelled')
    stopRef.current = null
    streamingAssistantId.current = null
    setStreaming(false)
    // Persist whatever partial content streamed so a stopped turn is recoverable.
    turnFlushRef.current?.()
    turnFlushRef.current = null
    if (pid) {
      setMessages((prev) => prev.map((m) => (m.id === pid ? { ...m, streaming: false, pending: false, imaging: false, thinkingActive: false } : m)))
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

  const regenerate = (assistantId: string, thinkingLevel?: string) => {
    const index = messages.findIndex((message) => message.id === assistantId)
    if (index < 1 || messages[index].role !== 'assistant') return
    const prompt = messages.slice(0, index).reverse().find((message) => message.role === 'user')
    if (prompt) void replayTurn(prompt.id, undefined, thinkingLevel)
  }

  const forkConversationAt = async (assistantId: string) => {
    const sourceId = activeRef.current
    if (!sourceId || streaming || preparing.current || turnConvRef.current) return
    let createdForkId: string | undefined
    try {
      await turnFinalizationRef.current
      if (activeRef.current !== sourceId) return
      const sourceConversation = await convStore.getConversation(accountId, sourceId)
      const sourceMessages = await msgStore.listMessages(accountId, sourceId)
      const selectedIndex = sourceMessages.findIndex((message) => message.id === assistantId && message.role === 'assistant')
      if (selectedIndex < 0) return
      // A live question's answers are saved after the assistant row that owns them.
      let end = selectedIndex + 1
      while (end < sourceMessages.length && isQuestionAnswer(sourceMessages[end])) end++
      const branchMessages = sourceMessages.slice(0, end)
      const forkId = newId()
      createdForkId = forkId
      const now = Date.now()
      const mediaRows = await attStore.listConversationAttachments(accountId, sourceId)
      const copied = branchRows(accountId, sourceId, forkId, branchMessages, mediaRows)
      await convStore.putConversation(accountId, {
        ...(sourceConversation ?? { pinned: false, archived: false, createdAt: now }),
        id: forkId, accountId, title: `Fork: ${sourceConversation?.title || 'Conversation'}`, titleSource: 'manual',
        pinned: false, archived: false, createdAt: now, updatedAt: now,
      })
      for (const media of copied.media) await attStore.putAttachment(accountId, media)
      for (const message of copied.messages) {
        await msgStore.putMessage(accountId, isQuestionAnswer(message) ? { ...message, role: 'tool' } : message)
      }
      const nextTurn = sourceMessages[end]?.createdAt
      for (const doc of await docStore.listConversationDocuments(accountId, sourceId)) {
        if (nextTurn != null && doc.createdAt >= nextTurn) continue
        await docStore.putDocument({ ...doc, id: newId(), accountId, conversationId: forkId })
      }
      await refreshList()
      setNewChatId(newId())
      if (activeRef.current === sourceId) setActiveId(forkId)
      setContinuityId(null)
      setSidebarOpen(false)
      toast.success('Fork created')
    } catch (error) {
      if (createdForkId) await convStore.deleteConversation(accountId, createdForkId).catch(() => undefined)
      toast.error(errorMessage(error))
    }
  }

  const revertResponse = async (assistantId: string) => {
    const conversationId = activeRef.current
    if (!conversationId || streaming || preparing.current || turnConvRef.current) return
    try {
      const rows = await msgStore.listMessages(accountId, conversationId)
      const responseIndex = rows.findIndex((message) => message.id === assistantId && message.role === 'assistant')
      const prompt = responseIndex > 0 ? [...rows.slice(0, responseIndex)].reverse().find((message) => message.role === 'user') : undefined
      if (!prompt) return
      const accepted = await confirm('Revert the chat to before this response? This removes the response and all later messages. Project files and artifacts stay unchanged; you can undo the transcript change.', {
        title: 'Revert chat', confirmText: 'Revert response',
      })
      if (!accepted || activeRef.current !== conversationId) return
      await turnFinalizationRef.current
      if (activeRef.current !== conversationId) return
      const versionId = await msgStore.deleteMessagesAfter(accountId, conversationId, prompt.id)
      messageViewCache.invalidate(accountId, conversationId)
      setLastRevert({ conversationId, versionId })
      setHistoryRevision((value) => value + 1)
      setIncompleteExecution(null)
      toast.success('Chat reverted. You can undo it below.')
    } catch (error) {
      toast.error(errorMessage(error))
    }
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
    if (!navigator.onLine) { toast.error('Reconnect to continue this reply.'); return }
    const { assistantId, content } = reconnectContinue
    setReconnectContinue(null)
    void sendIn(activeId, 'Please continue your previous answer from where you left off. Continue it exactly, do not repeat what is already written.', {
      appendUser: false,
      continuePartial: { assistantId, priorContent: content },
    })
  }

  const replayTurn = async (mid: string, newContent?: string, thinkingLevel?: string): Promise<boolean> => {
    if (activeId === null || streaming || preparing.current || turnConvRef.current) return false
    if (!navigator.onLine) { toast.error('Reconnect before changing this conversation.'); return false }
    const index = messages.findIndex((message) => message.role === 'user' && message.id === mid)
    if (index < 0) return false
    preparing.current = true
    setPreparingChat(true)
    try {
      if (messages.slice(index + 1).some((message) => message.role === 'user')) {
        const accepted = await confirm('This will replace later messages. A saved copy of the current transcript will be kept so the change can be undone.', {
          title: 'Save a version and replace?', confirmText: 'Replace messages',
        })
        if (!accepted) return false
      }
      if (activeRef.current !== activeId || !navigator.onLine || turnConvRef.current) return false
      await turnFinalizationRef.current
      if (activeRef.current !== activeId) return false
      const versionId = await msgStore.deleteMessagesAfter(accountId, activeId, mid, newContent)
      setLastRevert({ conversationId: activeId, versionId })
      messageViewCache.invalidate(accountId, activeId)
      if (activeRef.current !== activeId) return false
      const content = newContent ?? messages[index].content
      const next = [...messages.slice(0, index), { ...messages[index], content }]
      setFirstVisible((current) => Math.min(current, index))
      setMessages(next)
      activityOwnerRef.current = null
      turnSegmentsRef.current = []
      setTurnSegments([])
      setIncompleteExecution(null)
      setReconnectContinue(null)
      void sendIn(activeId, content, { appendUser: false, thinkingLevel })
      return true
    } catch (e) {
      toast.error(errorMessage(e))
      return false
    } finally {
      preparing.current = false
      setPreparingChat(false)
    }
  }

  const editMessage = (convId: string | number, messageId: string | number, content: string) =>
    String(convId) === activeId ? replayTurn(String(messageId), content) : Promise.resolve(false)


  const openAttachment = async (mediaId: string) => {
    const attachment = await attStore.getAttachment(accountId, mediaId)
    if (!attachment) { toast.error('This attachment is no longer available.'); return }
    const result = await attStore.downloadAttachment(attachment)
    if (result === 'saved') toast.success('File saved.')
    else if (result === 'failed') toast.error('Could not save the file. Please try again.')
  }

  const reuseAttachment = async (mediaId: string) => {
    const attachment = await attStore.getAttachment(accountId, mediaId)
    if (!attachment) { toast.error('This image is no longer available.'); return }
    if (!(attachment.isImage ?? attachment.mime.startsWith('image/'))) return
    const src = await attStore.blobToDataUrl(attachment)
    if (activeRef.current !== attachment.conversationId) return
    setReusableImage({ src, name: attachment.name, mime: attachment.mime })
    toast.success('Image added to the composer.')
  }

  const removeAttachment = async (messageId: string | number, mediaId: string) => {
    const message = await msgStore.getMessage(accountId, String(messageId))
    if (!message || message.role !== 'user') return
    const nextAttachments = (message.attachments ?? []).filter((file) => file.mediaId !== mediaId)
    const nextIds = (message.attachmentIds ?? []).filter((id) => id !== mediaId)
    await msgStore.putMessage(accountId, {
      ...message,
      attachments: nextAttachments.length ? nextAttachments : undefined,
      attachmentIds: nextIds.length ? nextIds : undefined,
    })
    await attStore.deleteAttachment(accountId, mediaId)
    messageViewCache.invalidate(accountId, message.conversationId)
    setMessages((prev) => prev.map((item) => item.id === messageId
      ? { ...item, attachments: nextAttachments.length ? nextAttachments : undefined, attachmentIds: nextIds.length ? nextIds : undefined, images: undefined }
      : item))
    toast.success('Attachment removed from the message.')
  }

  const openLightbox = (assistantId: string, index: number, restored?: string[]) => {
    const msg = messages.find((m) => m.id === assistantId)
    const imgs = restored ?? msg?.outputImages ?? []
    if (imgs[index]) setLightbox({ images: imgs, index })
  }

  /** Like/dislike an assistant response: store locally (survives reload) and
   *  mirror to the server for the admin analytics view. Re-clicking the same
   *  rating clears it. */
  const handleFeedback = useCallback(
    (assistantId: string, rating: 'like' | 'dislike') => {
      const convId = String(activeRef.current ?? activeId ?? '')
      if (!convId) return
      const current = run.state.messages.find((m) => m.id === assistantId)?.feedback
      const next = current === rating ? undefined : rating
      messageViewCache.invalidate(accountId, convId)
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
    [accountId, activeId, model, toast, run, setMessages],
  )


  const pending = pendingSubmission?.conversationId === (activeId ?? newChatId) ? pendingSubmission : null
  const showEmpty = activeId === null && !pending
  const turnPrompts = useMemo(() => {
    const prompts = new Map<string, string>()
    let last = ''
    for (const m of messages) {
      if (m.role === 'user') last = m.content
      if (m.role === 'assistant') prompts.set(m.id, last)
    }
    return prompts
  }, [messages])
  const activePendingQuestion = [...messages].reverse().find((message) => message.pendingQuestion)?.pendingQuestion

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

  const blocked = generatingIds.length || preparingChat || compactingId || queue.length
    ? 'Finish active tasks and queued messages before updating.'
    : editingDoc ? 'Save or close the open editor before updating.' : ''
  const updateGuard = canUpdate ? {
    blocked,
    prepare: async () => {
      const assertIdle = () => {
        if (blocked) throw new Error(blocked)
        if (runningTools.current || [...sessions.values()].some(item => item.busy || item.state.queue.length || item.turnConvRef.current || item.answeringRef.current)) {
          throw new Error('Finish active tasks and queued messages in all chats before updating.')
        }
        if (drafts.current.get(draftId)?.capturing) throw new Error('Finish recording or adding files before updating.')
      }
      assertIdle()
      await Promise.all([...sessions.values()].map(item => item.turnFinalizationRef.current))
      const db = await openDB()
      const discard = () => { void db.delete('settings', restartKey).catch(() => undefined) }
      const snapshot: RestartDrafts = {
        activeId, newChatId, pendingProject, newProjectGroup,
        drafts: new Map([...drafts.current].filter(([, draft]) => draft.text || draft.attachments?.length)),
      }
      await db.put('settings', snapshot, restartKey).catch(() => {
        throw new Error('Couldn’t save drafts. Free up storage and retry the update.')
      })
      try { assertIdle() } catch (error) { discard(); throw error }
      return discard
    },
  } : undefined

  return (
    <div className={`flex h-full flex-col overflow-hidden ${chatUi.darkCodeBlocks ? 'md-code-dark' : ''} ${chatUi.reduceMotion ? 'md-reduce-motion' : ''}`}>
      <div className="chat-layout flex h-full min-h-0 overflow-hidden">
        <div className={chatUi.focusMode || (previewDocked && !workspaceOpen) ? 'hidden' : 'contents'}>
        <Sidebar
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          conversations={conversations}
          onOpen={() => setSidebarOpen(true)}
          searchAccount={accountId}
          activeId={activeId}
        generatingIds={generatingIds}
        unreadIds={unreadIds}
          onSelect={(id) => { setDraftPrompt(''); setActiveId(String(id)) }}
          onNew={() => void newConversation()}
          onDeleted={handleDeleted}
        deletedConversations={deletedConversations}
        onRestore={restoreDeleted}
          onRenamed={handleRenamed}
          onPin={handlePinned}
          onArchive={handleArchived}
        workspaceOpen={workspaceOpen}
        workspaceUnread={!!unreadTabs?.length}
        onWorkspace={toggleWorkspace}
        onLibrary={(view) => { setSidebarOpen(false); setLibrary(view) }}
          onOpenSettings={() => setShowSettings(true)}
          updateGuard={updateGuard}
          onOpenUpdates={() => { setSidebarOpen(false); setShowSettings('updates') }}
          onOpenProject={isDesktop() ? () => setShowProject(true) : undefined}
          loading={loadingConversations}
        />
        </div>

      <main data-empty={showEmpty} className="chat-main flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface-0">
        <header className="sticky top-0 z-20 flex min-h-14 shrink-0 items-center gap-2 bg-surface-0/90 px-3 py-2 pt-[max(var(--safe-top),0.5rem)] backdrop-blur-md sm:px-4">
          <button aria-label="Open sidebar" onClick={() => { setPreviewingDoc(null); setSidebarOpen(true) }} className={`inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-lg text-ink-500 transition-colors hover:bg-surface-2 hover:text-ink-800 ${previewDocked ? '' : 'lg:hidden'}`}><Menu size={19} /></button>
          <div className="min-w-0 flex-1 truncate text-sm font-medium text-ink-800">
            {activeId ? conversations.find((conversation) => String(conversation.id) === activeId)?.title ?? (pending ? conversationTitle(pending.text) : 'Conversation') : newProjectGroup}
          </div>
          {activeId && messages.length > 0 && (
            <ShareChat key={activeId} messages={messages} onDownload={(content) => downloadDocument({ name: 'conversation.md', kind: 'md', content })} />
          )}
          <button type="button" onClick={toggleWorkspace} data-testid="workspace-toggle"
            aria-label="Toggle workspace panel" aria-expanded={workspaceOpen}
            aria-controls={workspaceOpen ? 'conversation-workspace' : undefined}
            aria-description={unreadTabs?.length ? 'New workspace updates' : undefined}
            title={workspaceOpen ? 'Close workspace' : unreadTabs?.length ? 'Open workspace · New updates' : 'Open workspace'}
            className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg px-2.5 text-sm font-medium text-ink-600 hover:bg-surface-2 hover:text-ink-900 aria-expanded:bg-surface-2">
            <span className="relative">
              <PanelRight size={18} aria-hidden="true" />
              {!!unreadTabs?.length && <span data-testid="workspace-unread" aria-hidden="true" className="workspace-dot" />}
            </span>
            <span className="workspace-toggle-label">Workspace</span>
          </button>
          <details className="relative shrink-0">
            <summary aria-label="Chat controls" title="Chat controls" className="flex h-9 w-9 cursor-pointer list-none items-center justify-center rounded-lg text-ink-500 hover:bg-surface-2 hover:text-ink-800"><MoreHorizontal size={18} /></summary>
            <div className="absolute right-0 top-full z-30 mt-1.5 w-56 rounded-xl border border-surface-3 bg-surface-0 p-1.5 shadow-xl">
              <div role="status" aria-live="polite" title={streaming ? 'Sing AI is responding' : 'Sing AI is ready'} className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs text-ink-600"><span className={streaming && chatUi.showTypingIndicator ? 'thinking-shimmer-text' : ''}>{streaming ? 'Replying' : 'Ready'}</span></div>
              {isDesktop() && <button type="button" onClick={(event) => { setShowProject(true); event.currentTarget.closest('details')?.removeAttribute('open') }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-ink-700 hover:bg-surface-2"><FolderTree size={14} /> Project files</button>}
              <button type="button" onClick={(event) => { setChatUi({ focusMode: !chatUi.focusMode }); event.currentTarget.closest('details')?.removeAttribute('open') }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-ink-700 hover:bg-surface-2">{chatUi.focusMode ? <EyeOff size={14} /> : <Eye size={14} />}{chatUi.focusMode ? 'Exit focus mode' : 'Focus mode'}</button>
            </div>
          </details>
        </header>

        <VerificationBanner />
        <ReturnNudge accountId={accountId} busy={streaming || preparingChat} onContinue={(id) => { setDraftPrompt(''); setActiveId(id); setContinuityId(id) }} />

        {continuityId === activeId && activeId && conversations.some((conversation) => conversation.id === activeId) && (
          <div className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 py-2 text-xs text-ink-500" data-testid="session-continuity">
            <span className="min-w-0 flex-1 truncate">
              Continuing: {conversations.find((conversation) => conversation.id === activeId)?.title}
              {taskPlan && ` · ${taskPlan.tasks.filter((task) => !['completed', 'cancelled'].includes(task.status)).length} tasks remaining`}
            </span>
            <button type="button" aria-label="Dismiss session context" onClick={() => setContinuityId(null)} className="rounded px-2 py-1 hover:bg-surface-2">Dismiss</button>
          </div>
        )}

        {error && (
          <div className="mx-auto mt-3 w-full max-w-3xl px-6">
            <RecoveryNotice message={error} guest={user?.role === 'guest'} onDismiss={() => setError(null)} onRetry={() => { setError(null); void Promise.all([metaApi.models().then(setModels), metaApi.limits().then(setLimits)]).catch((error) => setError(errorMessage(error))) }} />
          </div>
        )}

        <div className={showEmpty ? 'hidden' : 'relative min-h-0 flex-1'}>
          <div ref={scrollRef} onScroll={scroll.onScroll} onClickCapture={scroll.onClickCapture} className="absolute inset-0 overflow-y-auto" data-chat-scroll="true">
            {reconnectNotice && (
              <div className="sticky top-2 z-10 mx-auto mb-1 flex w-[calc(100%-2rem)] max-w-3xl items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700">
                <span>{reconnectNotice}</span>
                <button
                  onClick={() => setReconnectNotice(null)}
                  className="shrink-0 rounded px-1.5 text-[12px] font-medium hover:bg-amber-500/20"
                  aria-label="Dismiss connection notice"
                >Dismiss</button>
              </div>
            )}
            {showEmpty ? null : !pending && loadingMessages && messages.length === 0 ? (
              <MessageListSkeleton />
            ) : !pending && messages.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-ink-400">
                Start a conversation below.
              </div>
            ) : (
              <div ref={scroll.contentRef} className={`mx-auto flex w-full ${chatUi.focusMode ? 'max-w-5xl' : 'max-w-3xl'} flex-col ${chatUi.compactMode ? 'gap-3' : 'gap-6'} px-4 py-6`}>
                {firstVisible > 0 && (
                  <button onClick={showEarlier} className="self-center rounded-lg border border-surface-3 px-3 py-2 text-sm text-ink-700 hover:bg-surface-2">
                    Show earlier messages ({firstVisible})
                  </button>
                )}
                {messages.slice(firstVisible).map((m) => (
                  <MessageBubble
                    key={m.id}
                    message={{ ...m, isGuest: user?.role === 'guest' }}
                    prompt={turnPrompts.get(m.id)}
                    currentTask={m.streaming && taskPlan && taskPlan.conversationId === activeId && taskPlan.accountId === String(accountId)
                      ? taskPlan.tasks.find(task => task.status === 'in_progress' || task.status === 'reviewing')?.title
                      : undefined}
                    detailedActivity={devMode}
                    previewFile={(name) => {
                      const doc = documents.find(file => file.name === name && file.conversationId === activeId && file.accountId === String(accountId))
                      return doc ? () => setPreviewingDoc(doc) : undefined
                    }}
                    artifactCards={artifactCards.get(m.id)?.map((file) => (
                      <ArtifactCard key={file.id} file={file} active={file.id === previewingDoc?.id} onOpen={setPreviewingDoc} />
                    ))}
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
                    onFork={m.role === 'assistant' && !streaming ? () => void forkConversationAt(String(m.id)) : undefined}
                    onRevert={m.role === 'assistant' && !streaming ? () => void revertResponse(String(m.id)) : undefined}
                    onContinue={m.outputTruncated && m === messages.at(-1) ? continueGenerating : undefined}
                    onAskUserAnswer={
                      m.pendingQuestion
                        ? (pendingId, answer) => void handleAskUserAnswer(pendingId, m.pendingQuestion!.conversationId, answer)
                        : undefined
                    }
                    showPendingQuestion={false}
                    onThinkMore={m.role === 'assistant' && !streaming ? () => regenerate(m.id, 'high') : undefined}
                    onEditMessage={streaming ? undefined : editMessage}
                    onOpenLightbox={(i, images) => openLightbox(m.id, i, images)}
                    onOpenAttachment={openAttachment}
                    onRemoveAttachment={removeAttachment}
                    onReuseAttachment={m.role === 'user' ? reuseAttachment : undefined}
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
                {pending && <div className="space-y-6 px-2" data-testid="send-acknowledgment">
                  <div dir="auto" className="user-prompt ml-auto w-fit max-w-[90%] whitespace-pre-wrap rounded-2xl bg-surface-2 px-4 py-2.5 text-ink-900 [overflow-wrap:anywhere]">{pending.text}</div>
                  <TurnProgress startedAt={pending.startedAt} streaming />
                </div>}
              </div>
            )}
          </div>
          {scroll.detached && (
            <button
              onClick={scroll.jumpToLatest}
              title="Jump to latest"
              className="absolute bottom-2 right-3 z-20 inline-flex h-9 w-9 items-center justify-center rounded-full border border-surface-3 bg-surface-0 text-ink-700 shadow-sm transition-colors hover:bg-surface-2"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 5v14" />
                <path d="m19 12-7 7-7-7" />
              </svg>
              <span className="sr-only">Jump to latest</span>
            </button>
          )}
        </div>

        {lastDeleted && deletedConversations.some((conversation) => conversation.id === lastDeleted) && (
          <div role="status" className="mx-auto flex w-full max-w-3xl items-center justify-between px-4 py-2 text-xs text-ink-700">
            <span>Conversation moved to Trash.</span>
            <button type="button" className="rounded border border-surface-3 px-3 py-1.5 hover:bg-surface-2" onClick={() => void restoreDeleted(lastDeleted).catch((error) => toast.error(errorMessage(error)))}>Undo delete</button>
          </div>
        )}
        {lastRevert?.conversationId === activeId && (
          <div role="status" aria-live="polite" className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3 px-4 py-1.5 text-xs text-ink-500" data-testid="revert-undo">
            <span>Earlier transcript saved. Project files and artifacts were left as they are.</span>
            <button type="button" disabled={streaming || preparingChat} className="shrink-0 rounded border border-surface-3 px-2.5 py-1 text-ink-700 hover:bg-surface-2 disabled:opacity-50" onClick={() => void restoreTranscript(lastRevert.versionId).then(() => setLastRevert(null)).catch((error) => toast.error(errorMessage(error)))}>Undo</button>
          </div>
        )}

        {attachmentEmbedding && (
          <div role="status" aria-live="polite" className="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 py-1.5 text-xs text-brand-700 dark:text-brand-300" data-testid="attachment-embedding-status">
            <span className={chatUi.showTypingIndicator ? 'thinking-shimmer-text' : ''}>Indexing supported documents with the configured embedding model…</span>
          </div>
        )}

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

        {user?.role === 'guest' && !streaming && messages.some((message) => message.role === 'assistant' && message.content.trim()) && (
          <div className="shrink-0 border-t border-surface-2 bg-surface-1/70 px-4 py-2">
            <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3">
              <span className="text-xs text-ink-500">Keep what you made.</span>
              <button
                type="button"
                onClick={() => { navigate('/save') }}
                className="rounded-full border border-brand-500/30 px-3 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-500/10"
              >
                Save my assistant
              </button>
              <AppLink href="/login" className="rounded-full px-3 py-1.5 text-xs font-medium text-ink-700 hover:bg-surface-2">Sign in</AppLink>
            </div>
          </div>
        )}

        {user?.role === 'guest' && limits?.credits_remaining != null && (
          <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-3 px-4 py-2 text-xs text-ink-500" data-testid="guest-credits">
            <span>{(limits.credits_remaining / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 3 })} guest credits available · 5 one-time starter credits</span>
            <AppLink href="/register" className="rounded border border-surface-3 px-3 py-1.5 text-ink-700 hover:bg-surface-2">Create account</AppLink>
            <AppLink href="/login" className="rounded px-3 py-1.5 text-ink-700 hover:bg-surface-2">Sign in</AppLink>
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
            streaming={streaming}
          />
        )}

        {activePendingQuestion && (
          <AskUserPanel
            key={activePendingQuestion.pendingId}
            question={activePendingQuestion}
            onAnswer={(answer) => void handleAskUserAnswer(activePendingQuestion.pendingId, activePendingQuestion.conversationId, answer)}
          />
        )}



        {showEmpty && <ChatGreeting displayName={!personalized || user?.role === 'guest' ? '' : user?.name?.trim() || user?.username || ''} assistantName={assistantSetup.name} />}
        {queue.length > 0 && <MessageQueue items={queue} paused={paused} onRemove={run.remove} onResume={run.resume} />}
        <Composer
          key={draftId}
          draft={drafts.current.get(draftId)}
          onDraftChange={saveDraft}
          preparingChat={preparingChat || loadingMessages || loadingConversations}
          models={models}
          model={model}
          onModelChange={setModel}
          thinkingLevel={headerEffort}
          onThinkingLevelChange={setHeaderEffort}
          contextInfo={contextInfo}
          canCompact={!!activeId && !!model && messages.length >= 2 && !compactingId && !activePendingQuestion}
          compacting={!!compactingId && compactingId === activeId}
          onCommand={(action) => {
            if (action.kind === 'newChat') { void newConversation(); return }
            if (action.kind === 'mcp') {
              if (isDesktop()) setShowSettings(true)
              else toast.error('MCP server settings are available in the desktop workspace.')
              return
            }
            if (compactingId) { toast.error('Compaction is already in progress.'); return }
            if (!activeId || !model || streaming || activePendingQuestion) { toast.error('Open a conversation and wait for generation to finish before compacting.'); return }
            setCompactingId(activeId)
            const conversationId = activeId
            void (async () => {
              await turnFinalizationRef.current
              const all = await msgStore.listMessages(accountId, conversationId)
              if (all.length < 2) { toast.error('There are not enough messages to compact.'); return }
              const result = await compactConversation(accountId, conversationId, model, { fromIndex: 0, toIndex: Math.max(0, all.length - 2), modelInfo: models.find((m) => m.full_id === model) })
              if (result.ok) toast.success('Conversation compacted. Original messages are preserved.')
              else toast.error(result.error ?? 'Could not compact the conversation.')
            })().catch((e) => toast.error(errorMessage(e))).finally(() => setCompactingId(null))
          }}
          onSend={(c, t, v, a) => {
            setDraftPrompt('')
            return sendMessage(c, t, v, a)
          }}
          onStop={() => stop()}
          onSteer={(c, t, v, a) => sendMessage(c, t, v, a, true)}
          reusableImage={reusableImage}
          streaming={streaming}
          limits={limits}
          initialPrompt={draftPrompt}
          firstMessage={showEmpty}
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
                    user.preferred_language
                      ? user.preferred_language.split('-')[0]
                      : undefined,
                  )
              : undefined
          }
        />

        {showEmpty && <ChatSuggestions projectName={activeProject?.name} onExample={setDraftPrompt} />}
        {library && <ChatLibrary key={accountId} accountId={accountId} chats={conversations} view={library}
          onClose={() => setLibrary(null)} onMove={moveToProject}
          onNew={(group) => { setLibrary(null); void newConversation(group) }}
          onSelect={(id) => { setLibrary(null); setDraftPrompt(''); setActiveId(id) }}
          onFile={(file) => {
            setLibrary(null)
            setDraftPrompt('')
            setWorkspaceOpen(false)
            requestedFile.current = file
            if (file.conversationId === activeId) void refreshDocs(activeId)
            else setActiveId(file.conversationId)
          }}
        />}
        <CommandPalette
          open={commandPaletteOpen}
          conversations={conversations}
          onClose={() => setCommandPaletteOpen(false)}
          onSelect={(id) => { setDraftPrompt(''); setActiveId(String(id)); setContinuityId(String(id)) }}
          onNew={() => { setDraftPrompt(''); void newConversation() }}
          onSettings={() => setShowSettings(true)}
          onOpenProject={isDesktop() ? () => setShowProject(true) : undefined}
          onToggleSidebar={() => { if (window.innerWidth >= 1024) window.dispatchEvent(new CustomEvent('sing:toggle-sidebar')); else setSidebarOpen((value) => !value) }}
          onOpenModel={() => window.dispatchEvent(new CustomEvent('sing:open-model-selector'))}
        />
        {showSettings && (
          <SettingsModal
            onClose={() => setShowSettings(false)}
            updateGuard={updateGuard}
            openUpdates={showSettings === 'updates'}
            beforeClear={async () => {
              const all = [...sessions.values()]
              if (all.some(item => item.busy) || compactingId) {
                throw new Error('Stop the active replies or let them finish before clearing local data.')
              }
              for (const item of all) item.organizer.current?.abort()
              await Promise.all(all.map(item => item.turnFinalizationRef.current))
            }}
            onLocalDataCleared={handleLocalDataCleared}
            onSaveRequired={user?.role === 'guest' ? () => { navigate('/save') } : undefined}
          />
        )}
        {viewingSubagent && messages.some((m) => Boolean(m.subagents?.[viewingSubagent.callId]) || m.trace?.activities?.some((a) => a.id === `subagent-${viewingSubagent.callId}`)) && (
          <SubagentDetailModal sub={{ ...viewingSubagent, ...(messages.flatMap((m) => m.subagents?.[viewingSubagent.callId] ? [m.subagents[viewingSubagent.callId]] : [])[0] ?? {}) }} onClose={() => setViewingSubagent(null)} />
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
            <aside className="fixed inset-y-0 right-0 z-40 hidden w-[min(760px,58vw)] lg:block" aria-label="Project explorer">
            <WorkspaceExplorer
              key={draftId + '/' + selectedPath}
              workspace={activeProject}
              embedded
              onClose={() => setShowProject(false)}
              onProjectChanged={applyProjectFolderToChat}
            />
            </aside>
          )}
        </Suspense>
      </main>
      {workspaceOpen && <WorkspacePanel
          onClose={() => setWorkspaceOpen(false)}
          plan={taskPlan}
          onCancelPlan={(id) => void handleCancelPlan(id)}
          onClearPlan={(id) => void handleClearPlan(id)}
          artifacts={documents}
          onPreview={(d) => { setWorkspaceOpen(false); setPreviewingDoc(d) }}
          onEdit={(d) => setEditingDoc({ name: d.name, content: d.content })}
          onDownload={downloadDocument}
          onDelete={(name) => void deleteDoc(name)}
          editing={editingDoc}
          onEditingContent={(name, content) => setEditingDoc({ name, content })}
          onSaveEditing={() => void saveEditedDoc()}
          onCancelEditing={() => { setEditingDoc(null); if (previewingDoc) setWorkspaceOpen(false) }}
          unreadTabs={unreadTabs} onSeen={seenWorkspace}
          defaultTab={unreadTabs?.[0] ?? (taskPlan ? 'tasks' : 'artifacts')}
        />}
      {previewingDoc && !workspaceOpen && (
        <HtmlPreviewModal
          key={previewingDoc.id}
          docked={previewDocked}
          name={previewingDoc.name}
          kind={previewingDoc.kind}
          content={previewingDoc.content}
          assets={documents}
          onClose={() => setPreviewingDoc(null)}
          onExport={() => downloadDocument(previewingDoc)}
          onEdit={methodForKind(previewingDoc.kind) === 'binary' ? undefined : () => {
            setWorkspaceOpen(true)
            setEditingDoc({ name: previewingDoc.name, content: previewingDoc.content })
          }}
          onDelete={() => void deleteDoc(previewingDoc.name)}
        />
      )}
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
    if (lower.includes('monthly credit limit')) return 'Web search provider limit reached'
    if (lower.includes('global credit budget')) return 'Global web search credit budget reached'
  }
  return trimDetail(result)
}

/** Download a persisted document as a real file with its agent-chosen filename.
 *  Content is saved raw (no server generation); the MIME type is guessed from
 *  the extension map (`fileKinds`). In the Tauri shell this routes through the
 *  native OS save dialog (webview downloads are silent/unreliable there). */
function downloadDocument(doc: Pick<LocalDocument, 'name' | 'kind' | 'content'>): void {
  const type = mimeForExtension(doc.name, doc.kind)
  const binary = binarySource(doc)
  if (binary) void saveImageSource(binary.src, doc.name)
  else void saveTextFile(doc.content, doc.name, type)
}

/** Finality comes from the endpoint, never a prose heuristic. */
export function interruptionReason(reason?: string): 'length' | 'incomplete' | undefined {
  return reason === 'length' || reason === 'incomplete' ? reason : undefined
}

function blankAssistant(id: string, convId: string): ViewMessage {
  return { id, accountId: '', conversationId: convId, role: 'assistant', content: '', createdAt: Date.now() }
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
  if (m.trace?.activities?.length) return [{
    label: 'Activity', done: true,
    entries: m.trace.activities.map((a) => {
      const output = typeof a.output === 'string' ? a.output : undefined
      // Older traces saved the first 160 characters of the shell envelope as detail.
      const legacyCommand = a.status === 'failed' && a.detail?.includes('"change_tracking"')
      return {
        ...a, kind: a.kind as ActivityKind, status: a.status as ActivityStatus, output,
        text: a.kind === 'thinking' ? a.summary : undefined,
        detail: legacyCommand ? commandErrorPreview(output ?? '') : a.detail,
        subagentCallId: a.kind === 'subagent' && a.id.startsWith('subagent-') ? a.id.slice(9) : undefined,
      }
    }),
  }]
  const items = (m.toolActivity ?? []).map((t) => ({
    id: String(t.id),
    kind: 'tool' as const,
    label: t.name === 'skill' ? toolNarrative(t.name, t.args) : t.name,
    detail: t.name === 'skill' ? undefined : t.display_result,
    output: t.name !== 'skill' && typeof t.result === 'string' ? t.result : undefined,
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
