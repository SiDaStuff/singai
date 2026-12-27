import { ArrowUp, Bot, Camera, FileText, FolderOpen, Image, Mic, Paperclip, Plus, Square, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { LimitInfo, ModelInfo } from '../lib/api'
import { useChatUi } from '../lib/chatUi'
import { attachmentPrompts } from '../lib/suggestions'
import { mimeForExtension } from '../lib/fileKinds'
import { compressImage } from '../lib/imageCompression'
import { AccuracyInfo, ContextIndicator, type ContextIndicatorData } from './ContextIndicator'
import { CameraCaptureModal } from './CameraCaptureModal'
import { AGENT_MODES, useAgentMode, setAgentMode } from '../lib/agentMode'
import {
  MAX_FILES_PER_MESSAGE,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  dataUrlByteSize,
  formatBytes,
} from '../lib/attachmentLimits'

/** A pending local attachment. Media is kept as a Blob so it can be uploaded; the
 *  backend independently validates MIME and size before storage. */
export interface PendingAttachment {
  /** Stable id (assigned at attach time) so the model can reference this file. */
  id?: string
  name: string
  mime: string
  size: number
  dataUrl: string
}

export type ComposerDraft = {
  text: string
  attachments?: PendingAttachment[]
  capturing?: boolean
}

/** Command execution result: immediate action or text prefill. */
export type CommandAction =
  | { kind: 'newChat' }
  | { kind: 'compact' }
  | { kind: 'mcp' }

interface ComposerProps {
  models: ModelInfo[]
  model: string
  onModelChange: (m: string) => void
  thinkingLevel?: string
  onThinkingLevelChange?: (level: string) => void
  onSend: (content: string, thinkingLevel: string, autoVariant: string, attachments?: PendingAttachment[]) => void | Promise<boolean | undefined>
  onSteer?: ComposerProps['onSend']
  onStop: () => void
  streaming: boolean
  limits: LimitInfo | null
  disabled?: boolean
  /** A prompt chosen from the empty-state examples; pre-fills the composer. */
  initialPrompt?: string
  /** Highlights the input when the user is starting their first turn in a chat. */
  firstMessage?: boolean
  draft?: ComposerDraft
  onDraftChange?: (next: ComposerDraft, restoreIfEmpty?: boolean) => void
  preparingChat?: boolean
  /** A previously-attached image from this session (browser memory only) that the
   *  user can re-use with one click, so image edits keep context without a
   *  re-upload and without any server-side persistence. */
  reusableImage?: { src: string; name: string; mime?: string }
  /** Desktop (Workspace) only: project folder bound to the active chat. */
  projectFolder?: { name: string; path: string } | null
  /** Desktop (Workspace) only: open native folder picker to set/change this chat's folder. */
  onPickProjectFolder?: () => void
  /** Desktop (Workspace) only: detach the project folder from this chat. */
  onClearProjectFolder?: () => void
  /** Desktop (Workspace) only: agent tools (file edits + commands) are offered. */
  showAgentMode?: boolean
  /** Transcribe a recorded audio Blob to text (mic button). When absent the mic
   *  button records and attaches the audio as a file instead. */
  onTranscribe?: (audio: Blob, mime: string) => Promise<string>
  /** Handle a command action (new chat, compact, mcp). Called when a user selects
   *  a command that requires an action beyond filling the composer. */
  contextInfo?: ContextIndicatorData | null
  compacting?: boolean
  canCompact?: boolean
  onCommand?: (action: CommandAction) => void
}

/** MIME types the backend accepts. Anything else is rejected before upload so the
 *  user gets an immediate, specific message instead of a failed turn. */
const ACCEPTED_MIME: Record<string, true> = {
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
  'image/gif': true,
  'image/heic': true,
  'image/heif': true,
  'image/avif': true,
  'image/svg+xml': true,
  'text/plain': true,
  'text/csv': true,
  'text/markdown': true,
  'text/html': true,
  'text/xml': true,
  'text/javascript': true,
  'text/typescript': true,
  'text/x-python': true,
  'text/x-rust': true,
  'text/x-go': true,
  'text/x-c': true,
  'text/x-c++': true,
  'text/x-java-source': true,
  'text/x-csharp': true,
  'text/x-ruby': true,
  'text/x-php': true,
  'text/x-kotlin': true,
  'text/x-swift': true,
  'text/x-scala': true,
  'text/x-lua': true,
  'text/x-r': true,
  'text/x-perl': true,
  'text/x-sql': true,
  'text/x-scss': true,
  'text/x-sass': true,
  'text/x-less': true,
  'text/x-rst': true,
  'text/x-tex': true,
  'text/css': true,
  'text/jsx': true,
  'text/tsx': true,
  'text/yaml': true,
  'text/tab-separated-values': true,
  'text/powershell': true,
  'text/bat': true,
  'text/rtf': true,
  'application/json': true,
  'application/xml': true,
  'application/javascript': true,
  'application/graphql': true,
  'application/toml': true,
  'application/x-sh': true,
  'application/manifest+json': true,
  'application/pdf': true,
  'application/msword': true,
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': true,
  'application/vnd.ms-excel': true,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': true,
  'application/vnd.ms-powerpoint': true,
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': true,
  'application/vnd.oasis.opendocument.text': true,
  'application/vnd.oasis.opendocument.spreadsheet': true,
  'application/zip': true,
  'application/x-7z-compressed': true,
  'application/gzip': true,
  'audio/mpeg': true,
  'audio/wav': true,
  'audio/ogg': true,
  // MediaRecorder (mic) output on Chromium/Android and Safari.
  'audio/webm': true,
  'audio/mp4': true,
  'video/mp4': true,
  'video/webm': true,
}

/** Resolve a usable MIME type. Browsers report an EMPTY type for many code and
 *  text files (`.md`, `.py`, `.ts`, …), so fall back to the extension map. */
function resolveMime(file: File): string {
  const reported = (file.type || '').toLowerCase()
  if (reported && reported !== 'application/octet-stream') return reported
  return mimeForExtension(file.name)
}

/** True when the resolved MIME is one the backend accepts. */
function isAcceptedMime(mime: string): boolean {
  if (ACCEPTED_MIME[mime]) return true
  // Any other text/* subtype is a text file the backend can fold into context.
  return mime.startsWith('text/')
}

/** The "/" command menu: quick prompts or actions. Commands with `action` trigger
 *  immediate behavior via `onCommand`; others prefill the composer text. */
const CMD_LIST: { id: string; label: string; hint: string; prompt?: string; action?: CommandAction['kind'] }[] = [
  { id: '/explain', label: 'Explain this', hint: 'Explain the current conversation or attached files', prompt: 'Explain the current conversation context or attached files clearly and step by step.' },
  { id: '/review', label: 'Review this', hint: 'Look for issues and suggest concrete improvements', prompt: 'Review the current conversation context, workspace project, and attached files for issues. Explain the most important findings and suggest concrete improvements.' },
  { id: '/summarize', label: 'Summarize', hint: 'Pull out the key points and next steps', prompt: 'Summarize the current conversation context and attached files. Include the key points and useful next steps.' },
  {
    id: '/new',
    label: 'New chat',
    hint: 'Start a fresh conversation',
    action: 'newChat',
  },
  {
    id: '/compact',
    label: 'Compact now',
    hint: 'Summarize and compress this conversation',
    action: 'compact',
  },
  {
    id: '/mcp',
    label: 'MCP Status',
    hint: 'View connected MCP servers',
    action: 'mcp',
  },
]

export function Composer({
  models,
  model,
  onModelChange,
  thinkingLevel,
  onThinkingLevelChange,
  onSend,
  onSteer,
  onStop,
  streaming,
  limits,
  disabled,
  reusableImage,
  projectFolder,
  onPickProjectFolder,
  onClearProjectFolder,
  showAgentMode,
  onTranscribe,
  contextInfo,
  compacting,
  canCompact,
  onCommand,
  initialPrompt,
  firstMessage,
  draft,
  onDraftChange,
  preparingChat,
}: ComposerProps) {
  const chatUi = useChatUi()
  const [text, setText] = useState(() => initialPrompt || draft?.text || '')
  const [contextOpen, setContextOpen] = useState(false)
  const [offline, setOffline] = useState(() => !navigator.onLine)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    const sync = () => setOffline(!navigator.onLine)
    window.addEventListener('online', sync)
    window.addEventListener('offline', sync)
    return () => {
      mounted.current = false
      window.removeEventListener('online', sync)
      window.removeEventListener('offline', sync)
    }
  }, [])
  // Default effort is LOW: fast, minimal tool use. The user can raise it per turn.
  const [localThinkingLevel, setLocalThinkingLevel] = useState('low')
  const currentThinkingLevel = thinkingLevel ?? localThinkingLevel
  const updateThinkingLevel = (level: string) => {
    setLocalThinkingLevel(level)
    onThinkingLevelChange?.(level)
  }
  const [autoVariant, setAutoVariant] = useState('auto')
  const [attachments, setAttachments] = useState<PendingAttachment[]>(() => draft?.attachments ?? [])
  const [fileErr, setFileErr] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const audioRef = useRef<HTMLInputElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const appliedInitialPrompt = useRef(initialPrompt || '')
  useEffect(() => {
    if (!initialPrompt) {
      appliedInitialPrompt.current = ''
      return
    }
    // The state initializer already seeded this prompt on the first render.
    // Reapplying it in a passive effect can overwrite a quick user edit.
    if (appliedInitialPrompt.current === initialPrompt) {
      if (document.activeElement === document.body) taRef.current?.focus()
      return
    }
    appliedInitialPrompt.current = initialPrompt
    setText(initialPrompt)
    taRef.current?.focus()
  }, [initialPrompt])
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  /** "/" command menu open state (typing '/' at the start opens it). */
  const [cmdOpen, setCmdOpen] = useState(false)
  const [mentionOpen, setMentionOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!addMenuOpen) return
    const close = (e: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) setAddMenuOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [addMenuOpen])

  // --- Camera capture (real getUserMedia preview, not a file picker) ---
  const [cameraOpen, setCameraOpen] = useState(false)

  // --- Microphone recording (MediaRecorder → audio attachment) ---
  const [recording, setRecording] = useState(false)
  const [recordErr, setRecordErr] = useState<string | null>(null)
  const [transcribing, setTranscribing] = useState(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const streamRef = useRef<MediaStream | null>(null)
  const elapsedRef = useRef(0)
  const [recordSeconds, setRecordSeconds] = useState(0)
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const stopRecording = (send: boolean) => {
    const rec = recorderRef.current
    if (tickRef.current) {
      clearInterval(tickRef.current)
      tickRef.current = null
    }
    if (!rec) {
      setRecording(false)
      return
    }
    rec.onstop = () => {
      const mime = rec.mimeType || 'audio/webm'
      const blob = new Blob(chunksRef.current, { type: mime })
      chunksRef.current = []
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      recorderRef.current = null
      setRecording(false)
      setRecordSeconds(0)
      if (!send || blob.size === 0) return
      if (onTranscribe) {
        // Speech-to-text: insert the transcript into the composer so the user
        // can review/edit before sending (ChatGPT-style voice input).
        setTranscribing(true)
        onTranscribe(blob, mime)
          .then((text) => {
            if (text.trim()) {
              setText((prev) => (prev.trim() ? `${prev.trim()} ${text.trim()}` : text.trim()))
            }
          })
          .catch((e) => setRecordErr(String((e as Error).message ?? e)))
          .finally(() => setTranscribing(false))
      } else {
        const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm'
        void addAudioAttachment(blob, `recording-${Date.now()}.${ext}`, mime)
      }
    }
    rec.stop()
  }

  /** Attach a recorded audio Blob to the pending message. */
  const addAudioAttachment = async (blob: Blob, name: string, mime: string) => {
    handleFile([new File([blob], name, { type: mime })])
  }

  const startRecording = async () => {
    setRecordErr(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mounted.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      streamRef.current = stream
      const rec = new MediaRecorder(stream)
      recorderRef.current = rec
      chunksRef.current = []
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data)
      }
      rec.start()
      elapsedRef.current = 0
      setRecordSeconds(0)
      setRecording(true)
      tickRef.current = setInterval(() => {
        elapsedRef.current += 1
        setRecordSeconds(elapsedRef.current)
        // Hard cap: 5 minutes, then auto-stop and keep the recording.
        if (elapsedRef.current >= 300) stopRecording(true)
      }, 1000)
    } catch (e) {
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      const name = (e as DOMException)?.name
      if (name === 'NotAllowedError') setRecordErr('Microphone permission was denied. Allow mic access and try again.')
      else if (name === 'NotFoundError') setRecordErr('No microphone was found on this device.')
      else setRecordErr('Could not start recording.')
    }
  }


  const queuing = streaming && !!onSteer && chatUi.queueWhileBusy
  const available = !disabled && (!streaming || queuing)
  // Sending is blocked while another chat generates, but typing stays enabled.
  const canSend = available && !compacting && !offline && !preparingChat && !transcribing && !recording

  // Release the microphone if the composer unmounts mid-recording.
  useEffect(() => () => {
    if (tickRef.current) clearInterval(tickRef.current)
    streamRef.current?.getTracks().forEach((t) => t.stop())
  }, [])

  // A model is image-capable when its catalog input_modalities include image/video.
  const current = models.find((m) => m.full_id === model)
  const currentModalities = current?.input_modalities ?? ['text']
  const acceptsMedia =
    currentModalities.includes('image') || currentModalities.includes('video')

  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    const resize = () => {
      if (ta.value.length > 2000) {
        if (ta.style.height !== '200px') ta.style.height = '200px'
        return
      }
      ta.style.height = 'auto'
      ta.style.height = Math.min(ta.scrollHeight, 200) + 'px'
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [text])

  const atFileLimit = attachments.length >= MAX_FILES_PER_MESSAGE
  /** Mirror of `attachments` for the synchronous file-selection path (a state
   *  updater must stay pure, so the cap/limit checks read this ref instead). */
  const attachmentsRef = useRef<PendingAttachment[]>(attachments)
  useEffect(() => {
    attachmentsRef.current = attachments
  }, [attachments])

  // Serialize batches: rapid pastes/drops must share the same count/byte budget.
  const fileQueue = useRef(Promise.resolve())
  const pendingBatches = useRef(0)
  const [preparingFiles, setPreparingFiles] = useState(false)
  useEffect(() => {
    const capturing = recording || transcribing || cameraOpen || preparingFiles
    onDraftChange?.({ text, attachments, capturing })
    if (capturing) return () => onDraftChange?.({ text, attachments })
  }, [onDraftChange, text, attachments, recording, transcribing, cameraOpen, preparingFiles])
  const [draggingFiles, setDraggingFiles] = useState(false)
  const incomingFiles = useRef<(files: File[]) => void>(() => {})

  const handleFile = (files: FileList | File[] | null) => {
    if (!available || !files?.length) return
    const incoming = Array.from(files)
    pendingBatches.current += 1
    setPreparingFiles(true)
    if (fileRef.current) fileRef.current.value = ''
    if (audioRef.current) audioRef.current.value = ''
    if (cameraRef.current) cameraRef.current.value = ''
    fileQueue.current = fileQueue.current.then(async () => {
      setFileErr(null)
      const errors: string[] = []
      for (const file of incoming) {
        if (!mounted.current) return
        if (attachmentsRef.current.length >= MAX_FILES_PER_MESSAGE) {
          errors.push(`Only ${MAX_FILES_PER_MESSAGE} files can be sent at a time. Remaining files were not added.`)
          break
        }
        const mime = resolveMime(file)
        if (!file.size || file.size > MAX_FILE_BYTES) {
          errors.push(!file.size ? `"${file.name}" is empty.` : `"${file.name}" is ${formatBytes(file.size)} - the limit is ${formatBytes(MAX_FILE_BYTES)}.`)
          continue
        }
        if (!isAcceptedMime(mime)) {
          errors.push(`"${file.name}" has an unsupported type (${mime || 'unknown'}).`)
          continue
        }
        let blob: Blob = file
        let finalMime = mime
        try {
          const compressed = await compressImage(file, mime)
          blob = compressed.blob
          finalMime = compressed.mime
        } catch {
          // Keep the original if the native image encoder cannot decode it.
        }
        if (blob.size > MAX_FILE_BYTES) {
          errors.push(`"${file.name}" is ${formatBytes(blob.size)} - the limit is ${formatBytes(MAX_FILE_BYTES)}.`)
          continue
        }
        const bytes = attachmentsRef.current.reduce((n, a) => n + (a.size || dataUrlByteSize(a.dataUrl)), 0)
        if (bytes + blob.size > MAX_TOTAL_BYTES) {
          errors.push(`Adding "${file.name}" would exceed the ${formatBytes(MAX_TOTAL_BYTES)} total limit.`)
          continue
        }
        try {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => typeof reader.result === 'string'
              ? resolve(reader.result)
              : reject(new Error('No file data'))
            reader.onerror = reader.onabort = () => reject(new Error('File read failed'))
            reader.readAsDataURL(blob)
          })
          const next = [...attachmentsRef.current, { name: file.name, mime: finalMime, size: blob.size, dataUrl }]
          attachmentsRef.current = next
          setAttachments(next)
        } catch {
          errors.push(`Could not read "${file.name}". Try attaching it again.`)
        }
      }
      if (errors.length) setFileErr(errors.join(' '))
    }).catch(() => {
      setFileErr('Could not prepare the attachments. Try again.')
    }).finally(() => {
      pendingBatches.current -= 1
      setPreparingFiles(pendingBatches.current > 0)
    })
  }

  useEffect(() => {
    incomingFiles.current = (files) => handleFile(files)
  })

  // Native Tauri drops provide OS paths instead of browser File objects. The
  // desktop bridge reads only the explicitly dropped files, then sends them
  // through the same MIME, size, compression and queue checks as picker files.
  useEffect(() => {
    const onNativeDrop = (event: Event) => {
      const files = (event as CustomEvent<File[]>).detail
      if (Array.isArray(files) && files.length) incomingFiles.current(files)
    }
    const onNativeDrag = (event: Event) => {
      setDraggingFiles(available && Boolean((event as CustomEvent<boolean>).detail))
    }
    window.addEventListener('singai:native-file-drop', onNativeDrop)
    window.addEventListener('singai:native-file-drag', onNativeDrag)
    return () => {
      window.removeEventListener('singai:native-file-drop', onNativeDrop)
      window.removeEventListener('singai:native-file-drag', onNativeDrag)
    }
  }, [available])

  // Native File objects are captured synchronously before the clipboard/drag
  // data store expires. Ordinary text pastes and internal text drags stay native.
  useEffect(() => {
    const hasFiles = (data: DataTransfer | null) => !!data && (
      Array.from(data.types ?? []).includes('Files') ||
      Array.from(data.items ?? []).some((item) => item.kind === 'file') ||
      data.files?.length > 0
    )
    const paste = (event: ClipboardEvent) => {
      if (event.target !== taRef.current || !hasFiles(event.clipboardData)) return
      const data = event.clipboardData!
      const files = data.files?.length ? Array.from(data.files) : Array.from(data.items ?? [])
        .filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => !!file)
      if (!files.length) return
      // A clipboard may contain both media and text. Let the browser insert the
      // text at the selection while attaching each file just once.
      if (!data.getData('text/plain')) event.preventDefault()
      incomingFiles.current(files)
    }
    const drag = (event: DragEvent) => {
      if (!hasFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = available ? 'copy' : 'none'
      setDraggingFiles(available)
    }
    const clearDrag = () => setDraggingFiles(false)
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) clearDrag()
    }
    const drop = (event: DragEvent) => {
      clearDrag()
      if (!hasFiles(event.dataTransfer)) return
      event.preventDefault() // Never navigate the app to a dropped file.
      incomingFiles.current(Array.from(event.dataTransfer?.files ?? []))
    }
    document.addEventListener('paste', paste)
    window.addEventListener('dragenter', drag)
    window.addEventListener('dragover', drag)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    window.addEventListener('dragend', clearDrag)
    window.addEventListener('blur', clearDrag)
    return () => {
      document.removeEventListener('paste', paste)
      window.removeEventListener('dragenter', drag)
      window.removeEventListener('dragover', drag)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
      window.removeEventListener('dragend', clearDrag)
      window.removeEventListener('blur', clearDrag)
    }
  }, [available])

  const submitting = useRef(false)
  const submit = async (steer = false) => {
    if (submitting.current) return
    if (pendingBatches.current > 0 || recording || transcribing) return
    const value = text.trim()
    const command = value.length <= 40 ? CMD_LIST.find((entry) => entry.id === value.toLowerCase()) : undefined
    if (command?.action && onCommand && attachments.length === 0) {
      onCommand({ kind: command.action })
      setText('')
      setCmdOpen(false)
      return
    }
    if ((!value && attachments.length === 0) || !canSend || !navigator.onLine) return
    // A re-used image carries no measured size; derive it from the payload so the
    // server's "no usable payload" check never rejects a valid attachment.
    const normalized = attachments.map((a) => ({
      ...a,
      size: a.size > 0 ? a.size : dataUrlByteSize(a.dataUrl),
    }))
    submitting.current = true
    let sent
    try {
      const send = steer && queuing ? onSteer : onSend
      sent = send(value, currentThinkingLevel, autoVariant, normalized.length ? normalized : undefined)
    } catch {
      submitting.current = false
      setFileErr('Could not send. Please try again.')
      return
    }
    setCmdOpen(false)
    taRef.current?.focus()
    setText('')
    attachmentsRef.current = []
    setAttachments([])
    setFileErr(null)
    try {
      if (sent && await sent === false) throw new Error()
    } catch {
      onDraftChange?.({ text, attachments: normalized }, true)
      setText((current) => current || text)
      if (normalized.length) {
        attachmentsRef.current = normalized
        setAttachments(normalized)
      }
      setFileErr('Message was not sent. Check your connection and local storage.')
    } finally {
      submitting.current = false
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Shortcuts: Enter send (or Shift+Enter when "Enter to send" is off),
    // Shift+Enter newline, Ctrl/Cmd+Enter send, Esc stop/cancel when streaming,
    // Ctrl/Cmd+Shift+A attach a file.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && !e.altKey) {
      const sends = e.ctrlKey || e.metaKey || (chatUi.enterToSend ? !e.shiftKey : e.shiftKey)
      if (sends) {
        e.preventDefault()
        if (!e.repeat) void submit(queuing && (e.ctrlKey || e.metaKey))
        return
      }
    }
    if (e.key === 'Escape' && cmdOpen) {
      setCmdOpen(false)
      return
    }
    if (e.key === 'Escape' && mentionOpen) {
      setMentionOpen(false)
      return
    }
    if (e.key === 'Escape' && streaming) {
      e.preventDefault()
      onStop()
      return
    }
    if (e.key.toLowerCase() === 'a' && (e.ctrlKey || e.metaKey) && e.shiftKey) {
      e.preventDefault()
      if (available && !atFileLimit) fileRef.current?.click()
      return
    }
    // '/' opens the command menu (only when the composer is empty/at start).
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ta = taRef.current
      if (ta && (ta.selectionStart ?? 0) === 0) setCmdOpen(true)
    }
  }

  return (
    <div className="chat-composer shrink-0 bg-surface-0 px-3 pb-[max(0.5rem,var(--safe-bottom))] pt-2 sm:px-5">
      {draggingFiles && (
        <div role="status" className="pointer-events-none fixed inset-4 z-50 flex items-center justify-center rounded-2xl border-2 border-dashed border-brand-400 bg-surface-0/95 p-6 text-center font-medium text-brand-600">
          Drop files to attach to your message
        </div>
      )}
      {offline && <p role="status" className="mb-2 text-center text-sm text-ink-700">You’re offline. Reconnect to send your draft.</p>}
      {preparingFiles && <p role="status" className="mb-1 text-center text-xs text-ink-500">Preparing attachments...</p>}
      <div className="mx-auto max-w-3xl">
        <div className="composer-box rounded-[1.45rem] border border-surface-3 bg-surface-0 transition-shadow">
          {/* Attachments sit ABOVE the message text, exactly where they will appear
              once sent, so the composer previews the final message layout. */}
          {(attachments.length > 0 || fileErr) && (
            <div className="flex flex-col gap-1.5 px-3 pt-2.5" data-testid="composer-attachments">
              {attachments.length > 0 && (
                <div className="flex max-h-[20dvh] flex-wrap items-center gap-1.5 overflow-y-auto">
                  {attachments.map((a, i) => (
                    <span
                      key={`${a.name}-${i}`}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-surface-3 bg-surface-2 py-1 pl-2 pr-1 text-[11px] text-ink-700"
                      data-testid="composer-attachment"
                    >
                      {a.mime.startsWith('image/') ? (
                        <img
                          src={a.dataUrl}
                          alt=""
                          className="h-6 w-6 shrink-0 rounded object-cover"
                        />
                      ) : (
                        <FileText size={13} className="shrink-0 text-brand-500" />
                      )}
                      <span className="min-w-0 max-w-44 truncate">{a.name}</span>
                      <span className="shrink-0 text-[10px] text-ink-400">{formatBytes(a.size)}</span>
                      <button
                        onClick={() => {
                          const next = attachmentsRef.current.filter((_, j) => j !== i)
                          attachmentsRef.current = next
                          setAttachments(next)
                        }}
                        className="h-12 w-12 shrink-0 rounded p-0.5 text-ink-400 hover:bg-surface-3 hover:text-ink-700 lg:h-auto lg:w-auto"
                        title={`Remove ${a.name}`}
                        aria-label={`Remove ${a.name}`}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                  <span className="text-[10px] tabular-nums text-ink-400" data-testid="attachment-count">
                    {attachments.length}/{MAX_FILES_PER_MESSAGE}
                  </span>
                </div>
              )}
              {fileErr && (
                <span role="alert" className="max-h-20 overflow-y-auto text-xs text-red-600 [overflow-wrap:anywhere]" data-testid="attachment-error">
                  {fileErr}
                </span>
              )}
            </div>
          )}
          {attachments.length > 0 && !text.trim() && !streaming && (
            <div className="flex flex-wrap gap-2 px-3 pt-2" aria-label="Attachment suggestions">
              {attachmentPrompts(attachments[0]).map((prompt) => (
                <button key={prompt} type="button" onClick={() => { setText(prompt); taRef.current?.focus() }} className="rounded-lg border border-surface-3 px-2.5 py-1.5 text-xs text-ink-700 hover:bg-surface-2">{prompt}</button>
              ))}
            </div>
          )}
          {recordErr && (
            <div className="flex items-start justify-between gap-2 px-3 pt-2" data-testid="record-error">
              <span className="text-[11px] text-red-600">{recordErr}</span>
              <button
                type="button"
                onClick={() => setRecordErr(null)}
                className="shrink-0 rounded p-0.5 text-ink-400 hover:text-ink-700"
                aria-label="Dismiss error"
              >
                <X size={12} />
              </button>
            </div>
          )}
          {(projectFolder || attachments.length > 0 || showAgentMode) && (
            <div className="px-3 pt-2">
              <button type="button" aria-expanded={contextOpen} onClick={() => setContextOpen((value) => !value)} className="flex items-center gap-1.5 rounded-full border border-surface-3 bg-surface-2/60 px-2.5 py-1 text-[10px] font-medium text-ink-600 hover:bg-surface-2" data-testid="working-set-toggle">
                <FolderOpen size={12} className="text-brand-500" /> Working set · {projectFolder ? projectFolder.name : 'this chat'}{attachments.length ? ` · ${attachments.length} file${attachments.length === 1 ? '' : 's'}` : ''}
              </button>
              {contextOpen && (
                <div className="mt-2 rounded-xl border border-surface-3 bg-surface-0 p-3 text-[11px] text-ink-600" data-testid="working-set-details">
                  <p className="font-medium text-ink-800">Context Sing can use</p>
                  <ul className="mt-1.5 space-y-1">
                    <li>Earlier messages in this conversation</li>
                    <li>Model: {(models.find((item) => item.full_id === model)?.display_name ?? model) || 'Automatic'}</li>
                    {projectFolder && <li>Workspace folder: <span className="break-all">{projectFolder.path}</span></li>}
                    {attachments.map((attachment) => <li key={attachment.id ?? attachment.name}>Attached file: {attachment.name}</li>)}
                    {showAgentMode && <li>Workspace tools follow the selected permission mode.</li>}
                  </ul>
                </div>
              )}
            </div>
          )}
          <div className="relative flex min-w-0 items-end gap-0.5 p-1 sm:gap-1 sm:px-1.5">
              {(!streaming || queuing) && (
                <div ref={addMenuRef} className="relative" onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setAddMenuOpen(false)
                    addMenuRef.current?.querySelector('button')?.focus()
                  }
                }}>
                  <button
                    onClick={() => setAddMenuOpen((o) => !o)}
                    disabled={!available || atFileLimit}
                    title={
                      atFileLimit
                        ? `Maximum ${MAX_FILES_PER_MESSAGE} files per message`
                        : 'Add a file, take a photo, or record audio'
                    }
                    aria-haspopup="menu"
                    aria-expanded={addMenuOpen}
                    className="inline-flex h-12 w-12 items-center justify-center rounded-lg text-ink-500 transition-colors hover:bg-surface-2 hover:text-ink-700 disabled:opacity-50 lg:h-10 lg:w-10"
                    data-testid="add-button"
                  >
                    <Plus size={16} />
                  </button>
                  {addMenuOpen && (
                    <div
                      role="menu"
                      className="absolute bottom-full left-0 z-30 mb-1.5 w-52 rounded-xl border border-surface-3 bg-surface-0 p-1 shadow-lg"
                      data-testid="add-menu"
                    >
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => {
                          setAddMenuOpen(false)
                          fileRef.current?.click()
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] text-ink-800 transition-colors hover:bg-surface-2"
                        data-testid="add-file"
                      >
                        {acceptsMedia ? <Image size={15} className="text-brand-500" /> : <Paperclip size={15} className="text-brand-500" />}
                        Attach a file
                      </button>
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => {
                          setAddMenuOpen(false)
                          setCameraOpen(true)
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] text-ink-800 transition-colors hover:bg-surface-2"
                        data-testid="add-camera"
                      >
                        <Camera size={15} className="text-brand-500" />
                        Take a photo
                      </button>
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => {
                          setAddMenuOpen(false)
                          audioRef.current?.click()
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] text-ink-800 transition-colors hover:bg-surface-2"
                        data-testid="add-audio"
                      >
                        <Mic size={15} className="text-brand-500" />
                        Upload audio
                      </button>
                    </div>
                  )}
                </div>
              )}
          <textarea
            ref={taRef}
            data-chat-input="true"
            spellCheck={text.length > 4000 ? false : undefined}
            rows={1}
            value={text}
            onChange={(e) => { const value = e.target.value; setText(value); setCmdOpen(value.length < 40 && /^\/[a-z]*$/i.test(value)); setMentionOpen(value.length < 40 && /^[#@][a-z]*$/i.test(value)) }}
            onKeyDown={onKeyDown}
            placeholder={queuing ? 'Queue a message or steer…' : firstMessage === false ? 'Reply…' : 'Message Sing AI…'}
            aria-label="Message Sing AI"
            disabled={disabled || (streaming && !chatUi.queueWhileBusy)}
            className="self-center block min-h-10 max-h-[min(200px,30dvh)] min-w-0 flex-1 resize-none bg-transparent px-1 py-2 text-base leading-6 text-ink-900 outline-none placeholder:text-ink-500 disabled:cursor-not-allowed"
          />
          {mentionOpen && (
            <div className="absolute inset-x-0 bottom-full">
              <div role="menu" aria-label="Add context" className="absolute bottom-full left-3 z-30 mb-1.5 w-[min(20rem,calc(100%-1.5rem))] rounded-xl border border-surface-3 bg-surface-0 p-1 shadow-lg">
                {/^@/i.test(text) && <button type="button" role="menuitem" onClick={() => { setMentionOpen(false); setText(''); fileRef.current?.click() }} className="block w-full rounded-lg px-3 py-2 text-left hover:bg-surface-2"><span className="block text-xs font-medium text-ink-800">@file · Attach a file</span><span className="block text-[10px] text-ink-500">Choose a file to add it to this message’s context.</span></button>}
                {projectFolder && /^#/i.test(text) && <button type="button" role="menuitem" onClick={() => { const remainder = text.replace(/^#project\s*/i, ''); setText(`Use the current workspace project to ${remainder}`.trimEnd()); setMentionOpen(false); taRef.current?.focus() }} className="block w-full rounded-lg px-3 py-2 text-left hover:bg-surface-2"><span className="block text-xs font-medium text-ink-800">#project · Use {projectFolder.name}</span><span className="block text-[10px] text-ink-500">This chat’s bound project folder will be available to Sing.</span></button>}
              </div>
            </div>
          )}
          {cmdOpen && onCommand && CMD_LIST.some((command) => command.id.startsWith(text.toLowerCase())) && (
            <div className="absolute inset-x-0 bottom-full">
              <div
                role="menu"
                className="absolute bottom-full left-3 z-30 mb-1.5 max-h-[42dvh] w-[min(18rem,calc(100%-1.5rem))] overflow-y-auto rounded-xl border border-surface-3 bg-surface-0 p-1 shadow-lg"
                data-testid="cmd-menu"
              >
                <div className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-ink-400">
                  Commands
                </div>
                {CMD_LIST.filter((c) => c.id.startsWith(text.toLowerCase() || '/')).map((c) => (
                  <button
                    key={c.id}
                    role="menuitem"
                    type="button"
                    onClick={() => {
                      setCmdOpen(false)
                      setText('')
                      if (c.action) {
                        // Action commands: trigger the callback instead of prefilling
                        onCommand?.({ kind: c.action } as CommandAction)
                      } else if (c.prompt !== undefined) {
                        // Prefill commands: set the text
                        setText(c.prompt)
                      }
                    }}
                    className="flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left text-[12.5px] text-ink-800 transition-colors hover:bg-surface-2"
                    data-testid={`cmd-${c.id}`}
                  >
                    <span className="mt-0.5 shrink-0 font-mono text-brand-500">{c.id}</span>
                    <span>
                      <span className="block font-medium text-ink-800">{c.label}</span>
                      <span className="block text-[11px] leading-snug text-ink-500">{c.hint}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
              {!streaming && (
                <button
                  onClick={() => (recording ? stopRecording(true) : void startRecording())}
                  disabled={!available}
                  title={
                    recording
                      ? (onTranscribe ? 'Stop recording and transcribe' : 'Stop recording and attach the audio')
                      : recordErr ?? 'Record audio with your microphone'
                  }
                  aria-pressed={recording}
                  className={`inline-flex h-12 w-12 items-center justify-center rounded-lg transition-colors disabled:opacity-50 lg:h-10 lg:w-10 ${
                    recording
                      ? 'animate-pulse bg-red-500/15 text-red-600 hover:bg-red-500/25'
                      : 'text-ink-500 hover:bg-surface-2 hover:text-ink-700'
                  }`}
                  data-testid="mic-button"
                >
                  {recording ? <Square size={14} /> : <Mic size={16} />}
                </button>
              )}
            {queuing && (text.trim() || attachments.length > 0) && (
              <>
                <button type="button" onClick={() => void submit(true)} disabled={!canSend || preparingFiles}
                  aria-keyshortcuts="Control+Enter Meta+Enter" title="Stop this reply and send your direction now (Ctrl/⌘ + Enter)"
                  className="shrink-0 rounded-lg px-2 py-2.5 text-xs font-medium text-ink-700 hover:bg-surface-2 disabled:opacity-50">
                  Steer
                </button>
                <button type="button" onClick={() => void submit()} disabled={!canSend || preparingFiles}
                  aria-label="Queue message" title="Queue after this reply"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 text-ink-800 hover:bg-surface-3 disabled:opacity-50 lg:mb-0.5 lg:h-9 lg:w-9">
                  <ArrowUp size={18} />
                </button>
              </>
            )}
            {streaming ? (
              <button
                onClick={onStop}
                aria-keyshortcuts="Escape" aria-label="Stop generating" title="Stop generating"
                className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand-600 text-white transition-opacity hover:bg-brand-500 lg:mb-0.5 lg:h-9 lg:w-9"
              >
                <Square size={15} fill="currentColor" />
              </button>
            ) : (
              <button
                onClick={() => void submit()}
                disabled={(!text.trim() && attachments.length === 0) || !canSend || preparingFiles}
                aria-label="Send"
                aria-keyshortcuts="Control+Enter Meta+Enter" title="Send"
                className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand-600 text-white transition-colors hover:bg-brand-500 disabled:cursor-not-allowed disabled:bg-surface-3 disabled:text-ink-400 lg:mb-0.5 lg:h-9 lg:w-9"
              >
                <ArrowUp size={18} />
              </button>
            )}
          </div>
          {reusableImage &&
            !attachments.some((a) => a.dataUrl === reusableImage.src) &&
            !streaming && (
              <div className="flex flex-wrap items-center gap-2 px-3 pb-3 pt-1">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-surface-3 bg-surface-2 px-2.5 py-1 text-[11px] text-ink-700">
                  <Image size={12} className="text-brand-500" />
                  <span className="max-w-40 truncate">{reusableImage.name}</span>
                </span>
                <button
                  onClick={() =>
                    setAttachments((prev) =>
                      prev.length >= MAX_FILES_PER_MESSAGE
                        ? prev
                        : [
                            ...prev,
                            {
                              name: reusableImage.name,
                              mime: reusableImage.mime ?? 'image/png',
                              size: 0,
                              dataUrl: reusableImage.src,
                            },
                          ],
                    )
                  }
                  className="rounded-lg border border-brand-400/40 bg-brand-500/10 px-2.5 py-1 text-[11px] font-medium text-brand-600 hover:bg-brand-500/20"
                >
                  Reuse this image
                </button>
              </div>
            )}
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => handleFile(e.target.files)}
          />
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(e) => handleFile(e.target.files)}
          />
          <input
            ref={audioRef}
            type="file"
            accept="audio/*"
            hidden
            onChange={(e) => handleFile(e.target.files)}
          />
          <CameraCaptureModal
            open={cameraOpen}
            onClose={() => setCameraOpen(false)}
            onCapture={(blob: Blob) => {
              handleFile([new File([blob], `photo-${Date.now()}.png`, { type: blob.type || 'image/png' })])
            }}
          />
        </div>
        <div className="composer-meta mt-1 flex min-w-0 flex-wrap items-center gap-x-1 px-1">
              <ModelSelect
                  models={models}
                  value={model}
                  onChange={onModelChange}
                  disabled={!available}
                  thinkingLevel={currentThinkingLevel}
                  onThinkingLevel={updateThinkingLevel}
                  autoVariant={autoVariant}
                  onAutoVariant={setAutoVariant}
                />
              {transcribing && (
                <span className="shrink-0 text-[11px] text-ink-500" data-testid="mic-transcribing">
                  Transcribing…
                </span>
              )}
              {recording && (
                <span
                  className="shrink-0 text-[11px] tabular-nums text-red-600"
                  data-testid="mic-recording-time"
                  title={onTranscribe ? 'Recording — press the stop button to transcribe' : 'Recording — press the stop button to attach the audio'}
                >
                  {Math.floor(recordSeconds / 60)}:{String(recordSeconds % 60).padStart(2, '0')}
                </span>
              )}
              {!streaming && onPickProjectFolder && (
                projectFolder ? (
                  <span
                    className="inline-flex max-w-44 items-center gap-1 rounded-lg border border-surface-3 bg-surface-2/80 pl-2 pr-1 py-1 text-[11.5px] text-ink-700"
                    title={`Project folder: ${projectFolder.path} (click to change)`}
                    data-testid="composer-project-folder"
                  >
                    <button
                      type="button"
                      onClick={onPickProjectFolder}
                      disabled={!available}
                      className="inline-flex min-w-0 items-center gap-1 text-left transition-colors hover:text-ink-900 disabled:opacity-50"
                    >
                      <FolderOpen size={13} className="shrink-0 text-brand-500" />
                      <span className="truncate font-medium">{projectFolder.name}</span>
                    </button>
                    {onClearProjectFolder && (
                      <button
                        type="button"
                        onClick={onClearProjectFolder}
                        disabled={!available}
                        className="shrink-0 rounded p-0.5 text-ink-400 transition-colors hover:bg-surface-3 hover:text-ink-700"
                        title="Remove project folder from this chat"
                        aria-label="Remove project folder"
                      >
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={onPickProjectFolder}
                    disabled={!available}
                    title="Attach a project folder to this chat"
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[12px] text-ink-500 transition-colors hover:bg-surface-2 hover:text-ink-700 disabled:opacity-50"
                    data-testid="composer-add-folder"
                  >
                    <FolderOpen size={14} />
                    <span className="hidden sm:inline">Folder</span>
                  </button>
                )
              )}
              {!streaming && showAgentMode && <AgentModeSelect />}
              {!streaming && showAgentMode && projectFolder && <span className="hidden max-w-32 truncate text-[10px] text-ink-400 md:inline" title={projectFolder.path}>in {projectFolder.name}</span>}
          <div className="composer-accuracy flex flex-1 justify-center"><AccuracyInfo /></div>
          {limits && !limits.unlimited && limits.max_concurrent_generations > 0 && (
            <span className="sr-only">{limits.max_concurrent_generations} simultaneous generations</span>
          )}
            {contextInfo !== undefined && onCommand && (
              <div className="ml-auto flex shrink-0">
                <ContextIndicator data={contextInfo} onCompact={() => onCommand({ kind: 'compact' })}
                  compacting={compacting} disabled={!canCompact || streaming || preparingChat || offline} />
              </div>
            )}
        </div>
      </div>
    </div>
  )
}

/** The agent permission-mode selector (desktop only): Plan / Ask / Auto / Yolo.
 *  Persisted locally and applied to every agent file edit + command. */
export function AgentModeSelect() {
  const mode = useAgentMode()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  const current = AGENT_MODES.find((m) => m.mode === mode) ?? AGENT_MODES[1]
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={current.hint}
        aria-expanded={open}
        aria-haspopup="listbox"
        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[12px] font-medium transition-colors ${
          mode === 'plan'
            ? 'text-sky-600 hover:bg-surface-2'
            : mode === 'auto'
              ? 'text-emerald-600 hover:bg-surface-2'
              : mode === 'yolo'
                ? 'text-red-600 hover:bg-surface-2'
                : 'text-ink-500 hover:bg-surface-2'
        }`}
        data-testid="agent-mode-select"
        aria-label={`Agent permission mode: ${current.label}. ${current.hint}`}
        data-mode-hint={current.hint}
      >
        <Bot size={14} />
        <span className="hidden sm:inline">{current.label}</span>
      </button>
      {open && (
        <div
          role="listbox"
          aria-label="Agent permission mode"
          className="absolute bottom-full left-0 z-30 mb-1.5 w-64 rounded-xl border border-surface-3 bg-surface-0 p-1 shadow-lg"
          data-testid="agent-mode-menu"
        >
          {AGENT_MODES.map((m) => (
            <button
              key={m.mode}
              type="button"
              role="option"
              aria-selected={m.mode === mode}
              onClick={() => {
                setAgentMode(m.mode)
                setOpen(false)
              }}
              className={`block w-full rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-2 ${
                m.mode === mode ? 'bg-surface-2' : ''
              }`}
            >
              <div className={`text-[12.5px] font-medium ${m.mode === mode ? 'text-brand-600' : 'text-ink-800'}`}>
                {m.label}
              </div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-ink-500">{m.hint}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}


function ModelSelect({
  models,
  value,
  onChange,
  disabled,
  thinkingLevel,
  onThinkingLevel,
  autoVariant,
  onAutoVariant,
}: {
  models: ModelInfo[]
  value: string
  onChange: (m: string) => void
  disabled?: boolean
  thinkingLevel: string
  onThinkingLevel: (v: string) => void
  autoVariant: string
  onAutoVariant: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener('sing:open-model-selector', show)
    return () => window.removeEventListener('sing:open-model-selector', show)
  }, [])
  const current = models.find((m) => m.full_id === value)
  const isAuto = value === 'auto' || value === ''
  const efforts: { v: string; label: string; hint: string; dot: string }[] = [
    { v: 'low', label: 'Low', hint: 'fast, minimal tools', dot: 'bg-ink-400' },
    { v: 'medium', label: 'Medium', hint: 'balanced', dot: 'bg-brand-400' },
    { v: 'high', label: 'High', hint: 'thorough', dot: 'bg-brand-500' },
    { v: 'ultra', label: 'Ultra', hint: 'tracked workflow for substantive work', dot: 'bg-red-500' },
  ]

  return (
    <div className="relative min-w-0 max-w-full" onKeyDown={(event) => {
      if (event.key === 'Escape' && open) {
        setOpen(false)
        event.currentTarget.querySelector('button')?.focus()
      }
    }}>
      <button
        onClick={() => !disabled && setOpen((o) => !o)}
        aria-expanded={open}
        disabled={disabled}
        title="Choose model and effort"
        className="inline-flex max-w-[min(16rem,54vw)] items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-ink-600 transition-colors hover:bg-surface-2 disabled:opacity-50"
        data-testid="model-select-toggle"
      >
        <span className="truncate">
          {isAuto ? ({ auto: 'Auto', fast: 'Fast', strong: 'Strong' }[autoVariant] ?? 'Auto') : (current?.display_name ?? value)}
        </span>
        <span className="shrink-0 text-ink-500">· {efforts.find((option) => option.v === thinkingLevel)?.label ?? thinkingLevel}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div
            className="model-popover absolute bottom-full left-0 z-20 mb-1 max-h-[min(60dvh,26rem)] w-[min(18rem,calc(100vw-3.25rem))] overflow-y-auto rounded-xl border border-surface-3 bg-surface-1 py-1 shadow-lg"
            data-testid="model-panel"
          >

            {/* Effort selector — moved from the inline pill into the model panel */}
            <div className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-ink-400">
              Effort
            </div>
            <div className="px-1.5 pt-1">
              {efforts.map((o) => {
                const active = thinkingLevel === o.v
                return (
                  <div key={o.v}>
                  {o.v === 'ultra' && <div className="mt-1 border-t border-surface-2 px-1.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-ink-400">Workflow</div>}
                  <button
                    key={o.v}
                    type="button"
                    onClick={() => onThinkingLevel(o.v)}
                    aria-pressed={active}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                      active ? 'bg-brand-600 text-white' : 'text-ink-700 hover:bg-surface-2'
                    }`}
                    data-testid={`effort-${o.v}`}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? 'bg-white' : o.dot}`} />
                    <span className="text-[13px] font-medium">{o.label}</span>
                    <span className={`ml-auto text-[11px] ${active ? 'text-white' : 'text-ink-400'}`}>
                      {o.hint}
                    </span>
                  </button>
                  </div>
                )
              })}
            </div>

            {/* Concrete model list */}
            <div className="border-t border-surface-2 px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-ink-400">
              Model
            </div>
            <div className="max-h-48 overflow-y-auto px-1.5 pb-1.5">
              {[{ v: 'auto', label: 'Auto', hint: 'strength-led' }, { v: 'fast', label: 'Fast', hint: 'speed first' }, { v: 'strong', label: 'Strong', hint: 'strongest only' }].map((o) => (
                <button key={o.v} type="button" onClick={() => { onChange('auto'); onAutoVariant(o.v); setOpen(false) }} className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-surface-2 ${isAuto && autoVariant === o.v ? 'text-brand-600' : 'text-ink-700'}`} data-testid={`variant-${o.v}`} aria-pressed={isAuto && autoVariant === o.v}>
                  <span className="font-medium">{o.label}</span><span className="ml-auto text-[11px] text-ink-400">{o.hint}</span>
                </button>
              ))}
              {models
                .filter((m) => m.full_id !== 'auto')
                .map((m) => (
                  <button
                    key={m.id}
                    aria-pressed={m.full_id === value}
                    onClick={() => {
                      onChange(m.full_id)
                      setOpen(false)
                    }}
                    className={`block w-full rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-surface-2 ${
                      m.full_id === value ? 'text-brand-600' : 'text-ink-700'
                    }`}
                  >
                    {m.display_name}
                  </button>
                ))}
              {models.length === 0 && (
                <div className="px-3 py-2 text-sm text-ink-400">No models available</div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
