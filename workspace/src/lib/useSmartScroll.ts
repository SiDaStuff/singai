import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Smart auto-scroll for the chat message list.
 *
 * Contract:
 *   * Auto-scroll keeps the latest content on screen — including token streaming
 *     inside one growing bubble — while the viewport is at the bottom.
 *   * Scrolling away from the bottom stops auto-scrolling; the viewport stays
 *     exactly where the user put it while content keeps rendering.
 *   * Being AT the bottom always means "following", no matter how the viewport
 *     got there (user scroll, momentum, layout shift, content shrink, a late
 *     programmatic pin). This is what keeps the "Jump to latest" affordance from
 *     appearing while the view is already at the bottom.
 *
 * Mechanics:
 *   * The ResizeObserver watches the INNER CONTENT element (via `contentRef`) —
 *     its box grows as tokens render, which is the signal the old implementation
 *     missed (it observed the fixed-height scroll container, so streaming never
 *     fired it). It re-attaches whenever that element mounts/unmounts (e.g. the
 *     empty state → first message transition).
 *   * Programmatic pins are INSTANT (no smooth animation, so mid-flight scroll
 *     events can never re-detach).
 *   * Detecting "was that scroll ours?" is done by remembering the exact
 *     `scrollTop` a pin landed on. Browsers dispatch `scroll` events
 *     ASYNCHRONOUSLY (next frame), so a synchronous boolean flag is useless —
 *     that was the bug that made every pin look like a user scroll and killed
 *     follow during streaming. A pin record stays valid for a short window and
 *     absorbs any number of scroll events that land on it (fast token growth can
 *     coalesce several pins into one event).
 *   * `jumpToLatest` smooth-scrolls inside a latch that absorbs the animation's
 *     own scroll events until it lands at the bottom.
 */

/** How long a programmatic pin record stays valid (ms). Long enough to absorb the
 *  async scroll event(s) it produces, short enough that a real user scroll right
 *  after a pin is still recognised as a gesture. */
const PIN_WINDOW_MS = 250
/** Tolerance (px) when matching a scroll position to a pin target. Fractional
 *  device pixel ratios make `scrollTop` land a fraction off the computed target. */
const PIN_EPSILON = 2
/** How many recent pin targets to remember. Streaming can pin several times
 *  before the browser delivers the first scroll event, and that event reports an
 *  EARLIER target than the newest one ??? a single record would miss it and read a
 *  programmatic pin as a user scroll (which detached follow mid-answer). */
const PIN_HISTORY = 8
/** Upper bound on how long a smooth "jump to latest" animation may absorb scroll
 *  events (ms). The latch normally ends the moment the viewport reaches the
 *  bottom; this is only a safety net for an interrupted animation. */
const JUMP_WINDOW_MS = 1500
/** Distance (px) from the bottom that still counts as "at the bottom". Absorbs
 *  sub-pixel rounding from fractional device pixel ratios (a 1px difference is
 *  visually the bottom); a real scroll gesture moves further than this. */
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
  /** Initial follow state (kept for API compatibility; follow state is owned by
   *  scroll gestures after mount — never force-detach on a prop change). */
  follow?: boolean
  /** Distance (px) from the bottom considered "at the bottom". */
  threshold?: number
  /** A value that changes whenever the scrollable content grows/shrinks (backup
   *  pin path; the content ResizeObserver is the primary streaming signal). */
  contentKey?: unknown
} = {}) {
  // Kept for API compatibility; follow state is intentionally gesture-driven.
  void follow
  void threshold
  const ref = useRef<T | null>(null)
  /** Attach to the element whose height changes with content (the inner message
   *  list). Falls back to observing the container when unset. */
  const contentRef = useRef<T | null>(null)
  /** Mirrors `contentRef.current` in state so the ResizeObserver re-attaches when
   *  the content element mounts (empty state → first message) or unmounts. */
  const [contentEl, setContentEl] = useState<T | null>(null)

  // Whether the user has scrolled away from the bottom (drives the affordance).
  // Starts ENGAGED: a freshly opened conversation must land at the bottom and
  // must not show "Jump to latest" before the user has scrolled anywhere.
  const [detached, setDetached] = useState(false)
  const detachedRef = useRef(false)
  /** True while a smooth "jump to latest" animation owns the scroll events. */
  const jumpingRef = useRef(false)
  /** Safety deadline for the smooth-jump latch. */
  const jumpDeadlineRef = useRef(0)
  /** Recent programmatic pin targets (newest last). A scroll event landing on any
   *  of them is ours, not the user's. */
  const pinHistoryRef = useRef<{ top: number; at: number }[]>([])

  // Instant pin: lands at the very bottom (distance 0), so even if the browser
  // fires a scroll event it evaluates as "at the bottom" and cannot detach the
  // user. Used for all follow-pins during streaming.
  const pinToBottom = useCallback(() => {
    const el = ref.current
    if (!el) return
    const before = el.scrollTop
    // Compute where the pin will land BEFORE assigning, so the record exists even
    // if the browser dispatches the scroll event synchronously (some engines do).
    const target = Math.max(0, el.scrollHeight - el.clientHeight)
    if (target === before) return
    const now = Date.now()
    const history = pinHistoryRef.current.filter((p) => now - p.at <= PIN_WINDOW_MS)
    history.push({ top: target, at: now })
    pinHistoryRef.current = history.slice(-PIN_HISTORY)
    el.scrollTop = el.scrollHeight
    // If the viewport did not actually move there is no scroll event to absorb;
    // keeping the record would swallow the user's next (real) scroll gesture.
    if (el.scrollTop === before) pinHistoryRef.current = pinHistoryRef.current.slice(0, -1)
  }, [])

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = ref.current
    if (!el) return
    if (behavior === 'smooth') {
      // Smooth jump: absorb the animation's own scroll events until it lands.
      jumpingRef.current = true
      jumpDeadlineRef.current = Date.now() + JUMP_WINDOW_MS
      pinHistoryRef.current = []
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      detachedRef.current = false
      setDetached(false)
    } else {
      pinToBottom()
      detachedRef.current = false
      setDetached(false)
    }
  }, [pinToBottom])

  // ---- Manual scroll handling.
  const onScroll = useCallback(() => {
    const el = ref.current
    if (!el) return
    const now = Date.now()
    // A smooth jump owns its own scroll events until it lands at the bottom.
    if (jumpingRef.current) {
      if (isAtBottom(el)) {
        jumpingRef.current = false
        detachedRef.current = false
        setDetached(false)
        return
      }
      if (now < jumpDeadlineRef.current) return
      // The animation was interrupted (user grabbed the scrollbar): fall through
      // and evaluate this scroll as a normal gesture.
      jumpingRef.current = false
    }
    // Was this scroll produced by one of our own pins? Compare against the recent
    // pin targets (scroll events arrive a frame later, so a synchronous flag
    // cannot work). Matching ANY recent target absorbs a burst of coalesced pins,
    // whose events can arrive out of order.
    const history = pinHistoryRef.current.filter((p) => now - p.at <= PIN_WINDOW_MS)
    pinHistoryRef.current = history
    // AT THE BOTTOM → following, whatever produced this scroll. Layout shifts,
    // content shrinking under the viewport, momentum settling, and late pin
    // events all land here; treating them as "the user scrolled away" is what
    // made "Jump to latest" appear while the view was already at the bottom.
    if (isAtBottom(el)) {
      if (detachedRef.current) {
        detachedRef.current = false
        setDetached(false)
      }
      return
    }
    if (history.some((p) => Math.abs(el.scrollTop - p.top) <= PIN_EPSILON)) return
    // A real scroll away from the bottom: stop following.
    if (!detachedRef.current) {
      detachedRef.current = true
      setDetached(true)
    }
  }, [])

  // ---- Content change (new message, nav, regenerate): pin if not detached.
  useEffect(() => {
    if (!detachedRef.current) {
      pinToBottom()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentKey, pinToBottom])

  // ---- Track the content element so the observer can (re)attach to it.
  useEffect(() => {
    if (contentRef.current !== contentEl) setContentEl(contentRef.current)
  })

  // ---- ResizeObserver on the CONTENT element: fires on every streaming-token
  // growth, image load, or code-block expansion (the container's own box is
  // fixed by layout and never changes, which is why observing it missed this).
  useEffect(() => {
    const target: T | null = contentEl ?? ref.current
    if (!target) return
    // Guard: some environments (jsdom, old browsers) lack ResizeObserver. The
    // content-change effect above already pins via `contentKey`; layout-growth
    // pinning is a progressive enhancement.
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const el = ref.current
      if (!el) return
      if (detachedRef.current) {
        // Content shrank under the viewport (a collapsed block, a removed row):
        // if we are now at the bottom the affordance is stale.
        if (isAtBottom(el)) {
          detachedRef.current = false
          setDetached(false)
        }
        return
      }
      // Never yank a reader mid-scroll.
      pinToBottom()
    })
    ro.observe(target)
    return () => {
      ro.disconnect()
    }
  }, [contentEl, pinToBottom])

  const jumpToLatest = useCallback(() => {
    scrollToBottom('smooth')
  }, [scrollToBottom])

  return { ref, contentRef, onScroll, detached, jumpToLatest, scrollToBottom, pinToBottom }
}
