import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { PendingAttachment } from '../components/Composer'
import type { ContextIndicatorData } from '../components/ContextIndicator'
import type { TurnStats } from '../components/DevStatsPanel'
import { emptyTrace, type ActivityGroup, type TurnSegment } from './activity'
import type { ExecutionContract } from './localTools'
import { newId } from './storage/interface'

type Input = {
  text: string
  level: string
  variant?: string
  attachments?: PendingAttachment[]
}
export type QueuedInput = Input & {
  id: string
  send: (input: Input) => Promise<boolean | undefined>
}
type Snapshot<M> = {
  messages: M[]
  contextInfo: ContextIndicatorData | null
  streaming: boolean
  preparingChat: boolean
  pendingSubmission: { conversationId: string; text: string; startedAt: number } | null
  attachmentEmbedding: boolean
  activityGroups: ActivityGroup[]
  turnSegments: TurnSegment[]
  reconnectNotice: string | null
  incompleteExecution: { remaining: { id: string; title: string; status: string }[] } | null
  devStats: TurnStats | null
  queue: QueuedInput[]
  paused: boolean
}
const ref = <T>(current: T) => ({ current })

/** One instance per conversation in this signed-in page. Each stream retains
 * its own callbacks and buffers, even when another chat becomes visible. Only
 * the displayed conversation subscribes to token and progress updates. */
export class ConversationRun<M> {
  private listeners = new Set<() => void>()
  private draining = false
  private finishing = false
  disposed = false
  state: Snapshot<M> = {
    messages: [], contextInfo: null, streaming: false, preparingChat: false, pendingSubmission: null,
    attachmentEmbedding: false, activityGroups: [], turnSegments: [],
    reconnectNotice: null, incompleteExecution: null, devStats: null, queue: [], paused: false,
  }
  readonly preparing = ref(false)
  readonly stopRef = ref<(() => void) | null>(null)
  readonly turnConvRef = ref<string | null>(null)
  readonly streamingAssistantId = ref<string | null>(null)
  readonly userCancelledRef = ref(false)
  readonly activityTrace = ref(emptyTrace())
  readonly turnSegmentsRef = ref<TurnSegment[]>([])
  readonly activityOwnerRef = ref<string | null>(null)
  readonly thinkingPhaseRef = ref<string | null>(null)
  readonly thinkingPhaseSeq = ref(0)
  readonly lastEventAtRef = ref(0)
  readonly executionContractRef = ref<ExecutionContract | null>(null)
  readonly planToolsTouchedRef = ref(false)
  readonly lastEffortRef = ref('low')
  readonly lastVariantRef = ref('auto')
  readonly turnFlushRef = ref<(() => void) | null>(null)
  readonly turnFinalizationRef = ref<Promise<void>>(Promise.resolve())
  readonly streamTargetRef = ref<string | null>(null)
  readonly organizer = ref<AbortController | null>(null)
  readonly liveQuestionsRef = ref(new Map<string, { requestId?: string; stored: Promise<void> }>())
  readonly answeringRef = ref<string | null>(null)
  readonly id: string
  private changed: (id: string, running: boolean) => void
  constructor(id: string, changed: (id: string, running: boolean) => void) {
    this.id = id
    this.changed = changed
  }
  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => { this.listeners.delete(notify) }
  }
  snapshot = () => this.state
  get busy() { return this.state.streaming || this.preparing.current || this.finishing || this.draining }
  get retained() { return this.busy || !!this.state.queue.length || !!this.liveQuestionsRef.current.size }
  private setter<K extends keyof Snapshot<M>>(key: K) {
    return (update: Snapshot<M>[K] | ((before: Snapshot<M>[K]) => Snapshot<M>[K])) => {
      if (this.disposed) return
      const before = this.state[key]
      const value = typeof update === 'function' ? update(before) : update
      if (Object.is(before, value)) return
      this.state = { ...this.state, [key]: value }
      for (const notify of this.listeners) notify()
    }
  }
  setMessages = this.setter('messages')
  setContextInfo = this.setter('contextInfo')
  setPendingSubmission = this.setter('pendingSubmission')
  setAttachmentEmbedding = this.setter('attachmentEmbedding')
  setActivityGroups = this.setter('activityGroups')
  setTurnSegments = this.setter('turnSegments')
  setDevStats = this.setter('devStats')
  setIncompleteExecution = this.setter('incompleteExecution')
  setReconnectNotice = this.setter('reconnectNotice')
  private updateStreaming = this.setter('streaming')
  private updatePreparing = this.setter('preparingChat')
  private setQueue = this.setter('queue')
  private setPaused = this.setter('paused')
  setPreparingChat = (busy: boolean) => {
    this.updatePreparing(busy)
    if (!busy) void this.drain()
  }
  setStreaming = (running: boolean) => {
    if (this.disposed || this.state.streaming === running) return
    this.updateStreaming(running)
    this.changed(this.id, running)
    if (running) return
    // The terminal callback installs its final write synchronously. Read it
    // after the callback returns, before admitting a follow-up in this chat.
    this.finishing = true
    queueMicrotask(async () => {
      try { await this.turnFinalizationRef.current }
      catch { this.pause() }
      finally { this.finishing = false; void this.drain() }
    })
  }
  enqueue(input: Input, send: QueuedInput['send'], first = false) {
    const item = { ...input, id: newId(), send }
    this.setQueue(queue => first ? [item, ...queue] : [...queue, item])
    if (first) this.setPaused(false)
    void this.drain()
  }
  remove = (id: string) => {
    this.setQueue(queue => queue.filter(item => item.id !== id))
    if (!this.state.queue.length) this.setPaused(false)
  }
  pause = () => { if (this.state.queue.length) this.setPaused(true) }
  resume = () => { this.setPaused(false); void this.drain() }
  private async drain() {
    if (this.disposed || this.busy || this.state.paused || !this.state.queue.length) return
    if (!navigator.onLine) { this.pause(); return }
    this.draining = true
    const [item, ...rest] = this.state.queue
    this.setQueue(rest)
    try {
      if (await item.send(item) === false) throw new Error('Not sent')
    } catch {
      this.setQueue(queue => [item, ...queue])
      this.pause()
    } finally {
      this.draining = false
      if (!this.state.streaming && !this.finishing && !this.state.paused) void this.drain()
    }
  }
  dispose() {
    this.disposed = true
    this.streamTargetRef.current = null
    this.stopRef.current?.()
    this.stopRef.current = null
    this.organizer.current?.abort()
    this.listeners.clear()
    this.state = { ...this.state, messages: [], queue: [] }
  }
}

export function useConversationRun<M>(id: string) {
  const [sessions] = useState(() => new Map<string, ConversationRun<M>>())
  const selected = useRef(id)
  const [generatingIds, setGeneratingIds] = useState<string[]>([])
  const [unreadIds, setUnreadIds] = useState<string[]>([])
  if (unreadIds.includes(id)) setUnreadIds(unreadIds.filter(item => item !== id))
  const run = useMemo(() => sessions.get(id) ?? new ConversationRun<M>(id, (owner, running) => {
    setGeneratingIds(ids => running ? [...new Set([...ids, owner])] : ids.filter(item => item !== owner))
    if (!running && owner !== selected.current) setUnreadIds(ids => [...new Set([...ids, owner])])
  }), [id, sessions])
  // Concurrent renders may be abandoned. Only a committed switch should mark
  // a chat as current or retain its new session in the live registry.
  useLayoutEffect(() => {
    selected.current = id
    sessions.set(id, run)
  }, [id, run, sessions])
  const state = useSyncExternalStore(run.subscribe, run.snapshot)
  useEffect(() => {
    // Idle history is already in IndexedDB and the bounded message view cache.
    for (const [key, other] of sessions) {
      if (key !== id && !other.retained && !other.organizer.current) {
        sessions.delete(key)
        other.dispose()
      }
    }
  }, [id, generatingIds, sessions])
  useLayoutEffect(() => {
    const all = sessions
    const flush = () => { for (const item of all.values()) item.turnFlushRef.current?.() }
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      // StrictMode remounts effects immediately. An empty run can be reused.
      for (const item of all.values()) if (item.retained || item.organizer.current) item.dispose()
    }
  }, [sessions])
  return { run, state, sessions, generatingIds, unreadIds }
}
