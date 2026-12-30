import { RichContent } from '../lib/richContent'
import { AppLink } from './AppLink'
import { assistantProse, streamingMarkdown } from '../lib/chatExperience'
import { TurnProgress } from './TurnProgress'
import { RecoveryNotice } from './RecoveryNotice'
import { AlertTriangle, BrainCircuit, Check, Copy, ExternalLink, FileText, GitBranch, Pencil, RefreshCw, RotateCcw, ThumbsDown, ThumbsUp, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useCopy } from '../lib/useCopy'
import { Markdown } from './Markdown'
import { SingAIMark } from './SingAILogo'
import { ActivityTimeline, TurnTimeline, type FilePreview } from './ActivityTimeline'
import { AssistantThinkingSkeleton, ImageGeneratingSkeleton } from './ChatSkeleton'
import type { ToolActivity } from '../lib/api'
import { formatRelativeTime } from '../lib/api'
import { useChatUi } from '../lib/chatUi'
import { formatBytes } from '../lib/attachmentLimits'
import { useStoredImages } from '../lib/useStoredImages'
import { saveImageSource } from '../lib/nativeSave'

export function AssistantAvatar({ variant = 'idle' }: { variant?: 'idle' | 'generating' }) {
  // The four-color brand mark IS the assistant avatar — rendered directly with a
  // consistent size, no padded/gray box around it.
  return <SingAIMark size={26} variant={variant} animated={variant === 'generating'} className="shrink-0" />
}

export function UserAvatar() {
  return (
    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface-3 text-ink-700">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" />
      </svg>
    </div>
  )
}

/** The message shape MessageBubble renders. Ids may be numeric (server-backed)
 *  or string UUIDs (local-first); both are exposed. */
interface BubbleMessage {
  id: number | string
  conversation_id?: number | string
  conversationId?: number | string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  /** When the message was sent. Local path: epoch ms; server path: epoch s.
   *  Shown only when the "Message timestamps" chat setting is on. */
  createdAt?: number
  trace?: { stopped?: boolean; elapsedMs?: number; commentary?: Array<{ before: string; text: string }> }
  passRate?: number
  pending?: boolean
  failed?: boolean
  /** A specific, user-facing failure reason (e.g. a provider error message). */
  isGuest?: boolean
  errorCode?: string
  errorMessage?: string
  /** The turn finished normally but produced no user-facing content (a distinct
   *  recoverable terminal, not a blank success and not a hard failure). */
  emptyResponse?: boolean
  thinking?: string
  thinkingActive?: boolean
  thinkingTitle?: string
  toolActivity?: ToolActivity[]
  /** Live per-subagent status keyed by delegate tool-call id (Phase 4D). */
  subagents?: Record<string, { role: string; status: string; message?: string; retryable?: boolean; output?: string }>
  images?: string[]
  /** Files uploaded with this message (rendered above the text). */
  attachments?: { name: string; mime: string; size: number; mediaId?: string }[]
  outputImages?: string[]
  outputMediaIds?: string[]
  imageLabels?: { text: string; kind: 'generated' | 'edited' | 'upload' }[]
  imaging?: boolean
  /** True when the response hit the provider output token limit. */
  outputTruncated?: boolean
  /** Why the response ended short: 'length' (output cap) | 'incomplete' (interrupted/EOF) | 'thinking_only'. */
  incompleteReason?: 'length' | 'incomplete' | 'thinking_only'
  /** An ask_user pause: awaiting the user's answer. */
  pendingQuestion?: {
    pendingId: string
    question: string
    options: string[]
    allowFreeText: boolean
    conversationId: string
  }
}

interface MessageBubbleProps {
  prompt?: string
  currentTask?: string
  detailedActivity?: boolean
  previewFile?: FilePreview
  artifactCards?: React.ReactNode
  message: BubbleMessage
  mediaAccountId?: string
  mediaRevision?: number
  streaming?: boolean
  /** Optional unified activity timeline for this assistant response (ephemeral). */
  activityGroups?: import('../lib/activity').ActivityGroup[]
  /** The interleaved transcript (text / reasoning / tools in order) for the live
   *  turn. When present it replaces the separate timeline + answer rendering. */
  turnSegments?: import('../lib/activity').TurnSegment[]
  /** Epoch ms of the most recent stream event for this turn (silence detection).
   *  A getter so a token burst never re-renders the page just to update a clock. */
  lastEventAt?: () => number
  /** Open a popup with a named subagent's full stream/output. */
  onViewSubagent?: (callId: string) => void
  onRegenerate?: () => void
  canRegenerate?: boolean
  onFork?: () => void
  onRevert?: () => void
  onThinkMore?: () => void
  /** Edit one of the user's own messages. Resolves true on success. */
  onEditMessage?: (convId: number | string, messageId: number | string, newContent: string) => Promise<boolean>
  /** Continue generating after an output-limit truncation. */
  onContinue?: () => void
  /** Submit an answer to a paused `ask_user` question. */
  onAskUserAnswer?: (pendingId: string, answer: string | null) => void
  /** Keep the legacy inline renderer available for isolated consumers/tests. */
  showPendingQuestion?: boolean
  /** Open the full-screen image viewer for the assistant's output image at index. */
  onOpenLightbox?: (index: number, images?: string[]) => void
  /** Open a stored user attachment. */
  onOpenAttachment?: (mediaId: string) => void
  /** Remove a stored user attachment from this message. */
  onRemoveAttachment?: (messageId: number | string, mediaId: string) => void
  /** Reuse a stored image in the composer. */
  onReuseAttachment?: (mediaId: string) => void
  /** Rate this assistant response (like/dislike → admin analytics). */
  onFeedback?: (rating: 'like' | 'dislike') => void
  /** The message's current rating, if the user gave one. */
  feedback?: 'like' | 'dislike'
}

/** A long completed response, shown truncated until the user expands it. */
function CollapsibleText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      {open ? (
        <Markdown content={text} />
      ) : (
        <Markdown content={text.slice(0, 4000)} />
      )}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-surface-3 bg-surface-1 px-2 py-1 text-[11px] font-medium text-ink-500 hover:bg-surface-2"
        data-testid="collapse-toggle"
      >
        {open ? 'Show less' : `Show all (${text.length.toLocaleString()} chars)`}
      </button>
    </div>
  )
}

function MessageBubbleInner({ message: original, prompt, currentTask, detailedActivity, previewFile, artifactCards, mediaAccountId, streaming, activityGroups, turnSegments, lastEventAt, onViewSubagent, onRegenerate, canRegenerate, onFork, onRevert, onThinkMore, onEditMessage, onContinue, onAskUserAnswer, showPendingQuestion = true, onOpenLightbox, onOpenAttachment, onRemoveAttachment, onReuseAttachment, onFeedback, feedback }: MessageBubbleProps) {
  const cleanContent = useMemo(() => original.role === 'assistant' ? assistantProse(original.content) : original.content, [original.role, original.content])
  const message = cleanContent === original.content ? original : { ...original, content: cleanContent }
  const { copied, copy, label } = useCopy(message.content)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [askAnswer, setAskAnswer] = useState('')
  const ui = useChatUi()
  const uploadedIds = useMemo(() => message.attachments?.flatMap((file) =>
    file.mime.startsWith('image/') && file.mediaId ? [file.mediaId] : [],
  ) ?? [], [message.attachments])
  const isUser = message.role === 'user'
  const { ref: galleryRef, images: galleryImages, loading: loadingImages } = useStoredImages(mediaAccountId, isUser ? uploadedIds : message.outputMediaIds, isUser ? message.images : message.outputImages, message.conversationId == null ? undefined : String(message.conversationId))
  // Normalized send-time for the (optional) timestamp row.
  const sentAt = message.createdAt != null && message.createdAt > 0
    ? (message.createdAt > 1e12 ? message.createdAt / 1000 : message.createdAt)
    : null

  // Compact mode: tighter bubble spacing; timestamps: an optional send-time on
  // both roles. All read from the chat-appearance settings (lib/chatUi).
  const rowGap = ui.compactMode ? 'gap-2' : 'gap-3'
  const assistantAvatar = ui.showAvatar ? <AssistantAvatar /> : null
  const local = prompt !== undefined
  const tail = turnSegments?.at(-1)
  // During a multi-pass turn, earlier prose belongs at its original position.
  // Only the last text is rendered as the answer outside the collapsible history.
  const answer = local && streaming && turnSegments?.some(step => step.kind !== 'text' && step.id !== 'context-prep')
    ? tail?.kind === 'text' ? assistantProse(tail.text) : ''
    : message.content
  const progress = (children?: React.ReactNode) => (
    <TurnProgress groups={activityGroups} segments={turnSegments} streaming={!!streaming} startedAt={message.createdAt}
      elapsedMs={message.trace?.elapsedMs} lastEventAt={lastEventAt} rate={message.passRate} answer={answer}
      interrupted={message.trace?.stopped || message.outputTruncated || message.failed || message.emptyResponse} detailed={detailedActivity}
      currentTask={currentTask} stage={message.thinkingTitle} onViewSubagent={onViewSubagent} preview={previewFile} commentary={message.trace?.commentary}>
      {children}
    </TurnProgress>
  )
  const textSize = ui.largerText ? 'text-base' : 'text-[0.95rem]'
  const userAlign = ui.alignUserRight ? 'ml-auto' : ''
  const respBorder = ui.messageSeparators ? 'border-b border-surface-2 pb-4' : ''
  const timestamp = ui.showTimestamps && sentAt ? (
    <span className="text-[10px] text-ink-400" data-testid="message-timestamp">
      {formatRelativeTime(sentAt)}
    </span>
  ) : null

  if (message.role === 'user') {
    // Images are shown as thumbnails; every other file is a labelled chip. Both
    // sit ABOVE the message text, matching the composer's preview.
    const files = (message.attachments ?? []).filter((a) => !a.mime.startsWith('image/'))
    const imageCount = message.images?.length || uploadedIds?.length || 0
    return (
      <div className={`group animate-fade-in flex ${rowGap} px-2`}>
        <div className={`flex min-w-0 max-w-[90%] flex-col items-end gap-1 sm:max-w-[85%] ${userAlign}`}>
          {imageCount > 0 && (
            <div ref={galleryRef} className="flex min-h-8 max-w-full flex-wrap justify-end gap-1.5">
              {galleryImages.map((src, i) => src ? (
                <div key={`${i}`} className="group/attachment relative">
                  <button
                    type="button"
                    onClick={() => uploadedIds[i] && onOpenAttachment?.(uploadedIds[i])}
                    className="block rounded-xl focus:outline-none focus:ring-2 focus:ring-brand-400"
                    aria-label={`Open attached image ${i + 1}`}
                  >
                    <img src={src} alt="Attached" loading="lazy" className="h-36 w-36 rounded-xl border border-white/20 object-cover shadow-sm" />
                  </button>
                  {uploadedIds[i] && (onReuseAttachment || onRemoveAttachment) && (
                    <div className="absolute bottom-1 left-1 right-1 flex gap-1 opacity-0 transition group-hover/attachment:opacity-100 focus-within:opacity-100">
                      {onReuseAttachment && <button type="button" onClick={() => onReuseAttachment(uploadedIds[i])} className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-black/65 px-1.5 py-1 text-[10px] font-medium text-white" title="Edit this image"><Pencil size={11} />Edit</button>}
                      {onRemoveAttachment && <button type="button" onClick={() => onRemoveAttachment(message.id, uploadedIds[i])} className="inline-flex items-center justify-center rounded-md bg-black/65 px-1.5 py-1 text-white" title="Remove attachment" aria-label="Remove attachment"><Trash2 size={11} /></button>}
                    </div>
                  )}
                </div>
              ) : <span key={i} className="text-xs text-ink-500">Image unavailable</span>)}
            </div>
          )}
          {files.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1.5" data-testid="user-attachments">
              {files.map((a, i) => (
                <div key={`${a.name}-${i}`} className="inline-flex max-w-full items-center gap-1 rounded-lg border border-surface-3 bg-surface-1 px-1.5 py-1 text-[11px] text-ink-700" title={`${a.name} (${formatBytes(a.size)})`}>
                  <button type="button" onClick={() => a.mediaId && onOpenAttachment?.(a.mediaId)} className="inline-flex min-w-0 items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left hover:text-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-400" aria-label={`Open ${a.name}`}>
                    <FileText size={12} className="shrink-0 text-brand-500" />
                    <span className="max-w-52 truncate">{a.name}</span>
                    <span className="shrink-0 text-[10px] text-ink-400">{formatBytes(a.size)}</span>
                    <ExternalLink size={11} className="shrink-0 text-ink-400" />
                  </button>
                  {a.mediaId && onRemoveAttachment && <button type="button" onClick={() => onRemoveAttachment(message.id, a.mediaId!)} className="rounded p-1 text-ink-400 hover:bg-surface-2 hover:text-red-600" title={`Remove ${a.name}`} aria-label={`Remove ${a.name}`}><Trash2 size={12} /></button>}
                </div>
              ))}
            </div>
          )}
          {editing ? (
            <div className="flex w-full flex-col gap-1.5">
              <textarea
                value={draft}
                aria-label="Edit message text"
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !event.nativeEvent.isComposing && !saving) setEditing(false)
                }}
                onChange={(e) => setDraft(e.target.value)}
                rows={2}
                autoFocus
                data-testid="edit-textarea"
                className="w-full rounded-xl border border-brand-400 bg-surface-0 px-3 py-2 text-[0.95rem] text-ink-900 outline-none"
              />
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setEditing(false)}
                  className="rounded-lg px-2 py-1 text-xs text-ink-500 hover:bg-surface-2"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    const value = draft.trim()
                    if (!value || saving || !onEditMessage) return
                    setSaving(true)
                    void onEditMessage(
                      (message.conversation_id ?? message.conversationId) as number | string,
                      message.id,
                      value,
                    ).then((ok) => {
                      setSaving(false)
                      if (ok) setEditing(false)
                    })
                  }}
                  disabled={saving || !draft.trim() || !onEditMessage}
                  className="rounded-lg bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-500 disabled:opacity-50"
                >
                  {saving ? 'Saving…' : 'Save and regenerate'}
                </button>
              </div>
            </div>
          ) : message.content && !(message.content === '[attachment]' && (imageCount || files.length)) ? (
            <div dir="auto" className={`user-prompt max-w-full whitespace-pre-wrap rounded-2xl bg-surface-2 px-4 py-2.5 ${textSize} leading-relaxed text-ink-900 [overflow-wrap:anywhere]`}>
              {message.content}
            </div>
          ) : (
            <div className="rounded-2xl bg-surface-2 px-3 py-1.5 text-xs text-ink-700">
              {imageCount > 0
                ? `Attached ${imageCount} image${imageCount === 1 ? '' : 's'}`
                : `Attached ${files.length} file${files.length === 1 ? '' : 's'}`}
            </div>
          )}
          <div className="message-actions flex flex-wrap items-center gap-1 pr-1" data-testid="user-message-actions">
            {timestamp}
            <button
              onClick={() => {
                setDraft(message.content)
                setEditing(true)
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-ink-500 transition-colors hover:bg-surface-2 hover:text-ink-900"
              title="Edit message"
              disabled={!onEditMessage || editing}
              aria-label="Edit message"
              data-testid="user-edit-button"
            >
              <Pencil size={12} />
              <span>Edit</span>
            </button>
            <button
              onClick={copy}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-ink-500 transition-colors hover:bg-surface-2 hover:text-ink-900"
              title="Copy message"
              aria-label="Copy message"
              data-testid="user-copy-button"
            >
              {copied ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
              <span aria-live="polite">{label}</span>
            </button>
          </div>
        </div>
      </div>
    )
  }

  // ----- Assistant placeholder / pending (no tokens yet) -----
  if (message.pending && !local) {
    return (
      <div className={`animate-fade-in flex ${rowGap} px-2`} role="status" aria-live="polite" data-testid="assistant-loading">
        {assistantAvatar}
        <div className="min-w-0 max-w-full flex-1">
          {turnSegments && turnSegments.length > 0 ? (
            <TurnTimeline segments={turnSegments} streaming={streaming} lastEventAt={lastEventAt} onViewSubagent={onViewSubagent} autoOpenThinking={ui.autoOpenThinking} />
          ) : activityGroups && activityGroups.length > 0 ? (
            <ActivityTimeline groups={activityGroups} streaming={streaming} lastEventAt={lastEventAt} onViewSubagent={onViewSubagent} autoOpenThinking={ui.autoOpenThinking} />
          ) : (
            <AssistantThinkingSkeleton />
          )}
          {artifactCards}
        </div>
      </div>
    )
  }

  // ----- Empty-completion state (finished but produced no content) -----
  // A distinct, recoverable terminal: the model finished its turn without writing
  // any user-facing text, and no tool work was produced. Show a targeted message
  // rather than a blank success bubble. (Hard generation errors use `failed`.)
  // A file or image is a real result, even when no prose followed it.
  const hasImages = !!message.outputMediaIds?.length || galleryImages.length > 0
  if (!hasImages && (message.failed || message.emptyResponse)) {
    return (
      <div className={`animate-fade-in flex ${rowGap} px-2`}>
        {assistantAvatar}
        <div className="min-w-0 w-full max-w-3xl space-y-3">
          {local && progress()}
          {message.content && <div className={`md text-ink-700 [overflow-wrap:anywhere] ${textSize}`}><Markdown content={message.content} /></div>}
          {artifactCards}
          <RecoveryNotice message={message.errorMessage || (message.emptyResponse ? 'The assistant finished without generating a response. Please try again.' : undefined)} code={message.errorCode} guest={message.isGuest} onRetry={canRegenerate && onRegenerate ? onRegenerate : undefined}>
            {message.content && <button type="button" onClick={copy} className="rounded-lg border border-surface-3 px-3 py-1.5 text-xs hover:bg-surface-2" title="Copy response"><span aria-live="polite">{label}</span></button>}
            <AppLink href="/support">Get help</AppLink>
          </RecoveryNotice>
        </div>
      </div>
    )
  }

  // ----- Completed: normal, empty, or interrupted -----
  const isEmpty = !/\S/.test(message.content)

  return (
    <div className={`group flex items-start ${rowGap} px-2`} data-testid={message.pending ? 'assistant-loading' : undefined}>
      {assistantAvatar}
      <div className="min-w-0 max-w-full flex-1">
        {!local && (turnSegments && turnSegments.length > 0 ? (
          <TurnTimeline segments={turnSegments} streaming={streaming} lastEventAt={lastEventAt} onViewSubagent={onViewSubagent} autoOpenThinking={ui.autoOpenThinking} />
        ) : activityGroups && activityGroups.length > 0 ? (
          <ActivityTimeline groups={activityGroups} streaming={streaming} lastEventAt={lastEventAt} onViewSubagent={onViewSubagent} autoOpenThinking={ui.autoOpenThinking} />
        ) : null)}
        {/* Legacy (server-backed) path has no activity trace: show the same
            streamlined "Thinking" line the local path renders, never the raw
            chain-of-thought text. */}
        {!local && (!activityGroups || activityGroups.length === 0) && message.thinkingActive && (
          <div className="mb-2 flex items-center gap-2 text-[12px] font-medium" data-testid="thinking-line">
            <span className="thinking-shimmer-text">Thinking</span>
          </div>
        )}
        {!local && message.imaging && (message.outputImages ?? []).length === 0 && (
          <ImageGeneratingSkeleton />
        )}
        {local && progress(<>
          {artifactCards}
          {answer && <div className={`md chat-prose text-ink-800 [overflow-wrap:anywhere] ${ui.largerText ? 'chat-prose-large' : ''} ${respBorder}`}>
            {ui.collapseLongResponses && !streaming && answer.length > 8000 ? <CollapsibleText text={answer} /> : <Markdown streaming={streaming} content={streaming ? streamingMarkdown(answer) : answer} />}
          </div>}
        </>)}
        {!local && artifactCards}
        {hasImages && (
          <div ref={galleryRef} className="mb-2 flex min-h-12 flex-wrap gap-2">
            {loadingImages && <span className="text-xs text-ink-400">Loading images…</span>}
            {galleryImages.map((src, i) => {
              if (!src) return null
              const label = message.imageLabels?.[i]
              return (
                <figure key={`${i}`} className="relative group">
                  <button
                    onClick={() => onOpenLightbox?.(i, galleryImages)}
                    title="Open viewer"
                    className="block rounded-xl border border-surface-3 shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-400"
                  >
                    <img
                      src={src}
                      alt="Generated"
                      loading="lazy"
                      decoding="async"
                      className="block max-h-64 max-w-full rounded-xl"
                    />
                  </button>
                  {label && (
                    <figcaption
                      className={`absolute left-2 top-2 rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-white ${
                        label.kind === 'edited'
                          ? 'bg-brand-600/90'
                          : label.kind === 'generated'
                            ? 'bg-indigo-500/90'
                            : 'bg-emerald-600/90'
                      }`}
                    >
                      {label.text}
                    </figcaption>
                  )}
                  {/* Always-visible Download control: a hover reveal never fires on
                      touch screens (Android). Positioned over the image so it does
                      not add layout height. */}
                  <div className="absolute bottom-2 right-2 flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void saveImageSource(src, `sing-ai-image-${i + 1}.png`)}
                      className="rounded-md bg-black/60 px-2 py-1 text-[11px] font-medium text-white hover:bg-black/75"
                      title="Download"
                    >
                      Download
                    </button>
                  </div>
                </figure>
              )
            })}
          </div>
        )}
        {local || (turnSegments && turnSegments.length > 0) || isEmpty ? (
          null
        ) : (
          // Render live Markdown while streaming too (bold, code, lists, math),
          // so the stream looks styled as it arrives. rehype-katex/remark are
          // tolerant of partial content; the completed render finalizes it.
          <div className={`md chat-prose text-ink-800 [overflow-wrap:anywhere] ${ui.largerText ? 'chat-prose-large' : ''} ${respBorder}`}>
            {ui.collapseLongResponses && !streaming && message.content.length > 8000 ? (
              <CollapsibleText text={message.content} />
            ) : (
              <Markdown streaming={streaming} content={streaming ? streamingMarkdown(message.content) : message.content} />
            )}
          </div>
        )}
        {message.failed && hasImages && <RecoveryNotice message={message.errorMessage} code={message.errorCode} guest={message.isGuest} onRetry={canRegenerate ? onRegenerate : undefined} />}
        {message.outputTruncated && !streaming && (
          <div
            className="mt-2.5 flex flex-wrap items-center gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-[12px] text-amber-700 dark:text-amber-300"
            data-testid="incomplete-banner"
          >
            <AlertTriangle size={14} className="shrink-0 text-amber-500" />
            <span className="min-w-0 flex-1">
              {message.incompleteReason === 'thinking_only'
                ? 'The assistant paused after thinking without writing a reply.'
                : message.incompleteReason === 'incomplete'
                  ? 'This answer was interrupted and is incomplete.'
                  : 'Output limit reached — this answer is incomplete.'}
            </span>
            {onContinue && (
              <button
                onClick={onContinue}
                className="shrink-0 rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1 text-[11.5px] font-medium text-amber-800 transition-colors hover:bg-amber-500/25 dark:text-amber-200"
                title="Continue generating"
              >
                Continue generating
              </button>
            )}
          </div>
        )}
        {showPendingQuestion && message.pendingQuestion && (
          <div className="mt-2 max-w-sm rounded-xl border border-brand-500/25 bg-surface-1 p-3">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-brand-600">Question</span>
              {onAskUserAnswer && <button type="button" className="rounded-lg px-2 py-1 text-sm font-medium text-ink-600 hover:bg-surface-2"
                onClick={() => onAskUserAnswer(message.pendingQuestion!.pendingId, null)}>Skip</button>}
            </div>
            <p className="text-sm text-ink-800">{message.pendingQuestion.question}</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {message.pendingQuestion.options.map((opt) => (
                <button
                  key={opt}
                  onClick={() => onAskUserAnswer?.(message.pendingQuestion!.pendingId, opt)}
                  className="rounded-full border border-brand-400/40 bg-brand-500/10 px-2.5 py-1 text-[12px] font-medium text-brand-700 hover:bg-brand-500/20"
                >
                  {opt}
                </button>
              ))}
            </div>
            {message.pendingQuestion.allowFreeText && (
              <div className="mt-2 flex items-center gap-1.5">
                <input
                  value={askAnswer}
                  onChange={(e) => setAskAnswer(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const v = askAnswer.trim()
                      if (v) onAskUserAnswer?.(message.pendingQuestion!.pendingId, v)
                    }
                  }}
                  placeholder="Type your answer…"
                  className="w-full rounded-lg border border-surface-3 bg-surface-0 px-2.5 py-1.5 text-[13px] text-ink-900 outline-none focus:border-brand-400"
                />
                <button
                  onClick={() => {
                    const v = askAnswer.trim()
                    if (v) onAskUserAnswer?.(message.pendingQuestion!.pendingId, v)
                  }}
                  disabled={!askAnswer.trim()}
                  className="rounded-lg bg-brand-600 px-2.5 py-1.5 text-[12px] font-medium text-white hover:bg-brand-500 disabled:opacity-50"
                >
                  Send
                </button>
              </div>
            )}
          </div>
        )}
        <div className={`message-actions mt-1 flex flex-wrap items-center gap-1.5 ${streaming ? 'hidden' : ''}`}>
          {timestamp}
          {!isEmpty && (
            <button
              onClick={copy}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-ink-400 transition-colors hover:bg-surface-2 hover:text-ink-700"
              title="Copy message"
              aria-label="Copy response"
            >
              {copied ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
              <span aria-live="polite">{label}</span>
            </button>
          )}
          {canRegenerate && onRegenerate && (
            <button
              onClick={onRegenerate}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-ink-400 transition-colors hover:bg-surface-2 hover:text-ink-700"
              title="Regenerate response"
            >
              <RefreshCw size={12} /> Regenerate
            </button>
          )}
          {onThinkMore && !streaming && (
            <button
              onClick={onThinkMore}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-ink-400 transition-colors hover:bg-surface-2 hover:text-ink-700"
              title="Think more before answering"
            >
              <BrainCircuit size={12} /> Think
            </button>
          )}
          {onFeedback && !streaming && !isEmpty && (
            <>
              <button
                onClick={() => onFeedback('like')}
                className={`inline-flex items-center rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors hover:bg-surface-2 ${
                  feedback === 'like' ? 'text-emerald-600' : 'text-ink-400 hover:text-ink-700'
                }`}
                title="Good response"
                aria-pressed={feedback === 'like'}
                data-testid="feedback-like"
              >
                <ThumbsUp size={12} />
              </button>
              <button
                onClick={() => onFeedback('dislike')}
                className={`inline-flex items-center rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors hover:bg-surface-2 ${
                  feedback === 'dislike' ? 'text-red-600' : 'text-ink-400 hover:text-ink-700'
                }`}
                title="Poor response"
                aria-pressed={feedback === 'dislike'}
                data-testid="feedback-dislike"
              >
                <ThumbsDown size={12} />
              </button>
            </>
          )}
          {onFork && !streaming && (!isEmpty || hasImages || artifactCards) && (
            <button type="button" onClick={onFork} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-ink-400 transition-colors hover:bg-surface-2 hover:text-ink-700" title="Fork conversation from this response" data-testid="message-fork">
              <GitBranch size={12} /> Fork
            </button>
          )}
          {onRevert && !streaming && (!isEmpty || hasImages || artifactCards) && (
            <button type="button" onClick={onRevert} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-ink-400 transition-colors hover:bg-surface-2 hover:text-ink-700" title="Revert chat to before this response" data-testid="message-revert">
              <RotateCcw size={12} /> Revert
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/** NOT memoized: the expensive markdown/katex parse is already skipped by the
 *  memoized <Markdown> child for unchanged content, and memoizing this component
 *  on data-only props would serve stale callback closures (breaking message
 *  editing/regeneration). */
export function MessageBubble(props: MessageBubbleProps) {
  const conversationId = props.message.conversationId ?? props.message.conversation_id
  const context = useMemo(() => ({ accountId: props.mediaAccountId, conversationId: conversationId === undefined ? undefined : String(conversationId), revision: props.mediaRevision, previewFile: props.previewFile }), [props.mediaAccountId, conversationId, props.mediaRevision, props.previewFile])
  return <RichContent.Provider value={context}><MessageBubbleInner {...props} /></RichContent.Provider>
}
