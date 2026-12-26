import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Smart auto-scroll for the chat message list.
 *
 * Contract:
 *   * Auto-scroll keeps the latest content on screen — including token streaming
 *     inside one growing bubble — while the viewport is at the bottom.
 *   * Scrolling UP away from the bottom stops auto-scrolling; the viewport stays
 *     exactly where the user put it while content keeps rendering.
 *   * Being AT the bottom always means "following", no matter how the viewport
 *     got there (user scroll, momentum, layout shift, content shrink, a late
 *     programmatic pin).
 */

/** How long a programmatic pin record stays valid (ms). */
const PIN_WINDOW_MS = 1000
/** Tolerance (px) when matching a scroll position to a pin target. */
const PIN_EPSILON = 2
/** How many recent pin targets to remember during fast token bursts. */
const PIN_HISTORY = 64
/** Distance (px) from the bottom that still counts as "at the bottom". */
const BOTTOM_EPSILON = 2

/** True when the viewport is scrolled to (or within rounding of) the bottom. */
function isAtBottom(el: HTMLElement): boolean {
  const max = el.scrollHeight - el.clientHeight
  if (max <= 0) return true
  return max - el.scrollTop <= BOTTOM_EPSILON
}

export function useSmartScroll<T extends HTMLElement>({
  follow = true,
  threshold = 0,
  contentKey,
}: {
  follow?: boolean
  threshold?: number
  contentKey?: unknown
} = {}) {
  void follow
  void threshold
  const ref = useRef<T | null>(null)
  const contentRef = useRef<T | null>(null)

  const [detached, setDetached] = useState(false)
  const detachedRef = useRef(false)
  const openingRef = useRef(0)
  const pinHistoryRef = useRef<{ top: number; at: number }[]>([])

  const pinToBottom = useCallback(() => {
    const el = ref.current
    if (!el) return
    const before = el.scrollTop
    const target = Math.max(0, el.scrollHeight - el.clientHeight)
    if (target === before) return
    const now = Date.now()
    const history = pinHistoryRef.current.filter((p) => now - p.at <= PIN_WINDOW_MS)
    history.push({ top: target, at: now })
    pinHistoryRef.current = history.slice(-PIN_HISTORY)
    el.scrollTop = el.scrollHeight
    if (el.scrollTop === before) pinHistoryRef.current = pinHistoryRef.current.slice(0, -1)
  }, [])

  const scrollToBottom = useCallback((_behavior: ScrollBehavior = 'auto') => {
    const el = ref.current
    if (!el) return
    openingRef.current = 0
    detachedRef.current = false
    setDetached(false)
    pinToBottom()
  }, [pinToBottom])

  const onScroll = useCallback(() => {
    const el = ref.current
    if (!el) return
    const now = Date.now()
    const currentTop = el.scrollTop

    const history = pinHistoryRef.current.filter((p) => now - p.at <= PIN_WINDOW_MS)
    pinHistoryRef.current = history

    if (isAtBottom(el)) {
      if (openingRef.current) return
      if (detachedRef.current) {
        detachedRef.current = false
        setDetached(false)
      }
      return
    }
    if (history.some((p) => Math.abs(currentTop - p.top) <= PIN_EPSILON)) return

    if (!detachedRef.current) {
      detachedRef.current = true
      setDetached(true)
    }
  }, [])

  // Opening history is a deliberate request to read above the live edge.
  // Pause bottom pins before the fold grows, so the clicked row stays in view.
  // Native scroll anchoring handles layout changes above detached readers.
  const onClickCapture = useCallback((event: React.MouseEvent<T>) => {
    if (!(event.target instanceof Element) || !event.target.closest(':is(.turn-progress, .activity-stream) button[aria-expanded="false"]')) return
    detachedRef.current = true
    pinHistoryRef.current = []
    const el = ref.current
    const key = ++openingRef.current
    const group = event.target.closest('.turn-progress, .activity-stream')
    requestAnimationFrame(async () => {
      const animations = group?.getAnimations?.({ subtree: true }) ?? []
      await Promise.allSettled(animations.filter(a => a.effect?.getTiming().iterations === 1).map(a => a.finished))
      if (openingRef.current !== key) return
      openingRef.current = 0
      if (!el || el !== ref.current || !detachedRef.current) return
      detachedRef.current = !isAtBottom(el)
      setDetached(detachedRef.current)
    })
  }, [])

  // ---- Content change (new message, nav, regenerate, streamed segments): pin if not detached.
  useEffect(() => {
    if (!detachedRef.current) {
      pinToBottom()
    }
  }, [contentKey, pinToBottom])

  // ---- ResizeObserver on BOTH the inner content element and the scroll container:
  // fires on streaming-token growth, image load, code-block expansion, OR when a
  // bottom panel (WorkspacePanel / EditReviewBar / TaskPanel) resizes the viewport.
  useEffect(() => {
    const container = ref.current
    const content = contentRef.current
    if (!container && !content) return
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const el = ref.current
      if (!el) return
      if (detachedRef.current) {
        if (!openingRef.current && isAtBottom(el)) {
          detachedRef.current = false
          setDetached(false)
        }
        return
      }
      pinToBottom()
    })
    if (content) ro.observe(content)
    if (container && container !== content) ro.observe(container)
    return () => {
      ro.disconnect()
    }
  }, [contentKey, pinToBottom])

  const jumpToLatest = useCallback(() => {
    scrollToBottom('auto')
  }, [scrollToBottom])

  return { ref, contentRef, onScroll, onClickCapture, detached, jumpToLatest, scrollToBottom, pinToBottom }
}
