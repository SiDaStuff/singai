// Shared local-storage types. All records are partitioned by the authenticated
// Sing AI account id (the `accountId` prefix on keys), so one browser never leaks
// one account's data into another's.

/** A conversation header (metadata only; messages are separate records). */
export interface LocalConversation {
  id: string // client-generated crypto UUID
  /** Owner account id (stored on the record so list filtering is robust). */
  accountId: string
  title: string
  titleSource?: 'fallback' | 'auto' | 'manual'
  /** Recoverable deletion; retained locally until data is explicitly cleared. */
  deletedAt?: number
  pinned: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  /** Local chat organization. This never binds a folder or grants file access. */
  projectGroup?: string
  /** Desktop (Workspace) only: project folder bound to this conversation. */
  projectPath?: string
  projectName?: string
}

export type LocalMessageRole = 'user' | 'assistant' | 'system' | 'tool'

/** A file the user uploaded with a message. Metadata only — the bytes live in the
 *  attachments store (Blob), keyed by `mediaId`, so they can be re-forwarded on
 *  later turns without a re-upload. */
export interface LocalMessageAttachment {
  name: string
  mime: string
  size: number
  /** Media-store id for the stored Blob (present once persisted locally). */
  mediaId?: string
}

export interface LocalMessage {
  id: string // client-generated
  accountId: string
  conversationId: string
  role: LocalMessageRole
  content: string
  model?: string
  provider?: string
  inputTokens?: number
  outputTokens?: number
  usageSource?: 'provider' | 'estimated'
  createdAt: number
  /** Uploaded/generated images associated with this message (attachment ids). */
  attachmentIds?: string[]
  /** Ordered, account-local image outputs. Pixels live only in attachments. */
  outputMediaIds?: string[]
  /** Files uploaded with this message, rendered above the message text. */
  attachments?: LocalMessageAttachment[]
  /**
   * Persisted generation flags (optional → backwards compatible). `pending` marks
   * an assistant message that was still streaming when it was last written, so a
   * refresh can detect an interrupted in-flight turn and offer Continue. Terminal
   * turns record `pending:false` plus `truncated`/`incompleteReason` (mirrors the
   * UI-only outputTruncated/incompleteReason, persisted so it survives reload).
   */
  generation?: {
    failed?: boolean
    errorMessage?: string
    errorCode?: string
    pending?: boolean
    truncated?: boolean
    incompleteReason?: 'length' | 'incomplete' | 'thinking_only'
  }
  /**
   * Persisted turn trace (optional → backwards compatible): public summary text
   * and the tool/subagent activity rows so a reload shows the full working
   * narrative, not just the final answer. Bounded when written.
   */
  trace?: {
    /** Total time from submit to terminal response, including preparation. */
    elapsedMs?: number
    /** User stopped or redirected the generation, including during final prose. */
    stopped?: boolean
    /** Legacy aggregate. New turns save only provider summaries per phase. */
    thinking?: string
    /** The model-generated one-line "what I'm doing" title. */
    thinkingTitle?: string
    /** Bounded commentary in chronological order, indexed by the following activity. */
    commentary?: Array<{ before: string; text: string }>
    /** The ordered activity rows (tools, subagents, stages) for the turn. */
    activities?: Array<{
      id: string
      kind: string
      label: string
      summary?: string
      modelLabel?: string
      detail?: string
      status: string
      output?: unknown
      startedAt?: number
      endedAt?: number
    }>
  }
  /** The user's rating of this assistant response (mirrored to the server for
   *  admin analytics; kept locally so the thumbs state survives a reload). */
  feedback?: 'like' | 'dislike'
}

/** Source of a media record: user upload or AI generation. */
export type MediaSource = 'upload' | 'generated' | 'edited' | 'variation'

/**
 * An image/artifact Blob stored in IndexedDB (never base64 in localStorage).
 * Fields also form the **persistent media-context registry**: they record how an
 * image got into a conversation (source, parent, operation) so a follow-up turn
 * can automatically re-select the right reference without a re-upload.
 */
export interface LocalAttachment {
  id: string
  accountId: string
  conversationId: string
  messageId?: string
  kind: 'upload' | 'generated' | 'preview'
  name: string
  mime: string
  size: number
  blob: Blob
  createdAt: number
  /** Whether this is an image (drives edit/vision selection). */
  isImage?: boolean
  /** user upload, or a Sing-AI production (generate/edit/variation). */
  source?: MediaSource
  /** The media id this image was derived from (root = original upload/generation). */
  parentMediaId?: string
  /** For generated/edited images: the model + prompt/instruction that made it. */
  opModel?: string
  opPrompt?: string
  /** Short human label, e.g. "Current working version" when applicable. */
  label?: string
}

export interface LocalMemory {
  automatic?: boolean
  key: string
  accountId: string
  value: string
  updatedAt: number
}

export interface LocalSettings {
  accountId?: string
  theme?: string
  responseStyle?: 'concise' | 'balanced' | 'detailed'
  customInstructions?: string
  assistantName?: string
  accentColor?: string
  [k: string]: unknown
}

/**
 * An application-level paused `ask_user` generation (Phase 3). Persisted locally so
 * the pending question and the state needed to resume survive refresh/navigation.
 * Account-partitioned; only this browser knows about it (never the backend).
 */
export interface PendingQuestion {
  /** The turn-scoped pending id assigned by the backend. */
  id: string
  accountId: string
  conversationId: string
  question: string
  options: string[]
  allowFreeText: boolean
  /** When the question was asked (ms). */
  createdAt: number
  /** Model that was used, to resume with the same budget. */
  model: string
  /** When the question interrupted a task (Phase 4B): the plan + task that were
   *  put into `waiting_user` and must be returned to `in_progress` on answer. */
  planId?: string
  taskId?: string
  /** The user's answer, once provided (before that it is undefined). */
  answer?: string
  answeredAt?: number
}

export interface LocalSummary {
  /** `accountId:conversationId` (the primary key). */
  id: string
  accountId: string
  conversationId: string
  /** The oldest message id covered by this summary. */
  startMessageId: string
  /** The newest message id covered by this summary. */
  endMessageId: string
  /** Index range in the ordered message list this summary covers. */
  startIndex: number
  endIndex: number
  /** Summary version (increments when regenerated). */
  version: number
  /** When it was created (ms). */
  createdAt: number
  /** Model that produced it (user-facing id). */
  model?: string
  /** The generated summary text. */
  content: string
}

/** Transcript versions preserve messages before an edit or regeneration. */
export interface MessageVersion {
  id: string
  accountId: string
  conversationId: string
  createdAt: number
  label: string
  messages: LocalMessage[]
}

/** A lightweight export of everything local for backup/recovery. */
export interface LocalBackupManifest {
  schemaVersion: number
  exportedAt: number
  accountId: string
  conversations: LocalConversation[]
  messages: LocalMessage[]
  memories: LocalMemory[]
  messageVersions?: MessageVersion[]
  settings: LocalSettings | null
  /** Optional attachment Blobs (kept out of the JSON-only fields). */
  _attachments?: unknown[]
}

/** Client-generated, cryptographically secure id (UUID v4 via Web Crypto). */
export function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // Fallback: crypto.getRandomValues backed, RFC4122-ish.
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Partition key: namespaces a record under an account. */
export function pk(accountId: string | number, id: string): string {
  return `${accountId}:${id}`
}

// ---------------------------------------------------------------------------
// Task engine (Phase 4) — local-first task plans and tasks. Account-partitioned,
// conversation-scoped. Only ever stored in IndexedDB (backend stays stateless).
// ---------------------------------------------------------------------------

export type TaskStatus =
  | 'queued'
  | 'ready'
  | 'in_progress'
  | 'waiting_user'
  | 'blocked'
  | 'reviewing'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type TaskPlanStatus =
  | 'draft'
  | 'active'
  | 'waiting_user'
  | 'reviewing'
  | 'completed'
  | 'failed'
  | 'cancelled'

/** A single unit of work within a plan. */
export interface TaskRecord {
  /** Client-generated stable task id (never trusted from the model). */
  id: string
  planId: string
  accountId: string
  conversationId: string
  title: string
  description?: string
  completionCriteria?: string
  /** Task ids this task depends on completing first. */
  dependencies: string[]
  status: TaskStatus
  /** For this phase, always "main_agent". */
  assignee: 'main_agent'
  createdAt: number
  updatedAt: number
  startedAt?: number
  completedAt?: number
  /** Progress detail: last completion summary or failure reason / progress note. */
  result?: string
}

/** A plan is a collection of tasks for a larger user request. */
export interface TaskPlan {
  id: string
  accountId: string
  conversationId: string
  title: string
  objective: string
  status: TaskPlanStatus
  /** Version increments on each revision (optimistic concurrency). */
  version: number
  /** Optional concise planning rationale for the user. */
  rationale?: string
  createdAt: number
  updatedAt: number
  completedAt?: number
}
