import { describe, it, expect, beforeEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { useSmartScroll } from '../useSmartScroll'

/**
 * Drive `useSmartScroll` against a REAL div bound via `ref={ref}` (exactly how
 * ChatPage wires it), with jsdom geometry patched so growth and manual scrolls
 * are controllable and observable. The mock ResizeObserver mimics the real
 * contract: it fires only when the OBSERVED (content) element's box size
 * changes — never when the container scrolls. `scrollTo` is intercepted to
 * record calls so tests can assert exactly when/where we scroll.
 */
interface Panel {
  el: HTMLDivElement
  contentEl: HTMLElement | null
  setGeom: (h: number, c: number) => void
  setTop: (v: number) => void
  calls: Array<{ top: number; behavior?: string }>
  clientHeight: number
  scrollHeight: number
  scrollTop: number
}
const panels: Panel[] = []
let regIndex = 0
let resizeCb: ((el: HTMLElement) => void) | null = null

beforeEach(() => {
  panels.length = 0
  regIndex = 0
  resizeCb = null
  class MockRO {
    constructor(cb: ResizeObserverCallback) {
      resizeCb = (el: HTMLElement) => (cb as (entries: unknown[]) => void)([{ target: el }])
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockRO as never
})

function Driver({ contentKey }: { contentKey: number }) {
  const [content, setContent] = useState(contentKey)
  const { ref, contentRef, onScroll, detached, jumpToLatest } = useSmartScroll<HTMLDivElement>({
    follow: true,
    contentKey: content,
  })

  useEffect(() => {
    // React has set `ref.current` to the div by now (commit runs before effects).
    const el = ref.current!
    let st = 400
    let sh = 1000
    let ch = 600
    const calls: Array<{ top: number; behavior?: string }> = []
    Object.defineProperty(el, 'scrollTop', {
      get: () => st,
      set: (v: number) => {
        const clamped = Math.max(0, Math.min(v, Math.max(0, sh - ch)))
        if (st === clamped) return // real browsers do NOT fire scroll when nothing moved
        st = clamped
        el.dispatchEvent(new Event('scroll', { bubbles: true }))
      },
      configurable: true,
    })
    Object.defineProperty(el, 'scrollHeight', {
      get: () => sh,
      set: (v: number) => {
        sh = v
      },
      configurable: true,
    })
    Object.defineProperty(el, 'clientHeight', {
      get: () => ch,
      set: (v: number) => {
        ch = v
      },
      configurable: true,
    })
    el.scrollTo = ((opts?: ScrollToOptions | number, _y?: number) => {
      const top = Math.max(
        0,
        Math.min(typeof opts === 'object' ? opts?.top ?? 0 : (opts ?? 0), Math.max(0, sh - ch)),
      )
      st = top
      calls.push({ top, behavior: typeof opts === 'object' ? (opts?.behavior as string) : undefined })
      el.dispatchEvent(new Event('scroll', { bubbles: true }))
    }) as typeof el.scrollTo
    // Initial geometry: 1000/600 with scrollTop 400.
    el.scrollTop = 400
    const index = regIndex++
    panels[index] = {
      el,
      contentEl: null,
      setGeom: (h, c) => {
        sh = h
        ch = c
        st = Math.max(0, Math.min(st, Math.max(0, h - c)))
      },
      setTop: (v) => {
        el.scrollTop = v
      },
      calls,
      get scrollTop() {
        return st
      },
      get scrollHeight() {
        return sh
      },
      get clientHeight() {
        return ch
      },
    }
    return () => {
      delete panels[index]
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, onScroll])

  // A separate inner "content" div whose height the mock tracks, like the real
  // message-list element in ChatPage.
  useEffect(() => {
    const c = contentRef.current
    if (c && panels[regIndex - 1]) panels[regIndex - 1].contentEl = c
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentRef])

  return (
    <div>
      <div ref={ref} onScroll={onScroll} data-testid="scrollpane">
        <div ref={contentRef} data-testid="content" style={{ height: 1000 }} />
      </div>
      <span data-testid="detached">{String(detached)}</span>
      <button type="button" onClick={jumpToLatest}>
        jump-latest
      </button>
      <button type="button" onClick={() => setContent((n) => n + 1)} data-testid="advance">
        advance
      </button>
    </div>
  )
}

/** Simulate content growth: the CONTENT element resizes (RO observes it), not the container. */
function grow(index: number, height: number) {
  act(() => {
    const p = panels[index]
    p.setGeom(height, p.clientHeight)
    if (p.contentEl) {
      ;(p.contentEl as unknown as { style: { height: string } }).style.height = `${height}px`
      resizeCb?.(p.contentEl)
    } else {
      resizeCb?.(p.el)
    }
  })
}

describe('useSmartScroll', () => {
  it('follows new content to the bottom while the user is at the bottom', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    grow(0, 2000)
    expect(p.el.scrollTop).toBe(1400)
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
  })

  it('streams token growth (no contentKey change) and keeps the viewport pinned', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    // Streaming deltas mutate one message: scrollHeight grows with NO advance click.
    // In the real app this is exactly the ResizeObserver-on-content path.
    grow(0, 1600)
    grow(0, 2200)
    grow(0, 2800)
    expect(p.el.scrollTop).toBe(2800 - 600)
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
  })

  it('a manual scroll-up disables auto-follow so tokens no longer move the viewport', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(380)) // user scrolls up 20px — a real gesture
    const before = p.scrollHeight
    expect(p.el.scrollTop).toBe(380)
    // Streams keep growing + advancing; the viewport must not move.
    grow(0, 3000)
    act(() => screen.getByTestId('advance').click())
    expect(p.el.scrollTop).toBe(380)
    expect(p.scrollHeight).toBeGreaterThan(before)
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('true')
  })

  it('sub-pixel rounding at the bottom does not detach follow', () => {
    // Regression: fractional device pixel ratios leave scrollTop a fraction (or a
    // pixel) short of the computed maximum. That must still count as the bottom,
    // otherwise "Jump to latest" appears while the user is scrolled all the way
    // down.
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(399))
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
    grow(0, 3000)
    expect(p.el.scrollTop).toBe(2400)
  })

  it('Jump to latest scrolls to the bottom and resumes auto-follow', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(0)) // detach
    screen.getByText('jump-latest').click()
    // smooth jump → lands at bottom (clamped)
    expect(p.el.scrollTop).toBe(400)
    grow(0, 5000) // new content while following → pins
    expect(p.el.scrollTop).toBe(5000 - 600)
  })

  it('image loading (resize while detached) does not force a jump', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(0)) // reading old content
    grow(0, 8000) // image expands the list
    expect(p.el.scrollTop).toBe(0)
  })

  it('tool activity (content advance while detached) does not move the viewport', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(0))
    act(() => screen.getByTestId('advance').click())
    expect(p.el.scrollTop).toBe(0)
  })

  it('normal bottom-follow still works on fresh content after returning to bottom', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(400)) // at bottom
    grow(0, 1500)
    expect(p.el.scrollTop).toBe(900)
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
  })

  it('programmatic scrolls (pinning) do not disable follow', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(400)) // at bottom
    grow(0, 1200) // programmatic pin on growth
    expect(p.el.scrollTop).toBe(600)
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
  })

  it('scrolling back to the bottom manually re-engages follow (at-bottom means following)', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(0)) // detach
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('true')
    act(() => p.setTop(400)) // back at bottom
    // Being at the bottom is the definition of following: the affordance must
    // disappear and new content must keep the viewport pinned.
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
    grow(0, 5000)
    expect(p.el.scrollTop).toBe(5000 - 600)
  })

  it('a scroll event while already at the bottom never shows "Jump to latest"', () => {
    // Regression: layout shifts / momentum / late pin events dispatch scroll
    // events at the bottom; those used to detach follow and show the affordance
    // even though the user was scrolled all the way down.
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.el.dispatchEvent(new Event('scroll')))
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
    grow(0, 5000)
    expect(p.el.scrollTop).toBe(5000 - 600)
  })

  it('content shrinking under the viewport clears a stale detached state', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(0)) // detach while reading
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('true')
    // The list shrinks so the old position is now the bottom.
    act(() => {
      p.setGeom(600, 600)
      resizeCb?.(p.contentEl ?? p.el)
    })
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
  })

  it('absorbs a burst of coalesced pins whose scroll events arrive out of order', () => {
    // Regression: streaming pins several times before the browser delivers the
    // first scroll event, and that event reports an EARLIER target than the newest
    // one. A single pin record missed it, so a programmatic pin was read as a user
    // scroll and follow detached mid-answer (the "Jump to latest" button appeared
    // while the view was already pinned to the bottom).
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(400)) // at bottom
    grow(0, 1200) // pin #1 -> 600
    grow(0, 1400) // pin #2 -> 800
    grow(0, 1600) // pin #3 -> 1000
    expect(p.el.scrollTop).toBe(1000)
    // The browser now delivers the FIRST pin's scroll event (stale position).
    act(() => {
      p.el.scrollTop = 600
      p.el.dispatchEvent(new Event('scroll'))
    })
    // It must be recognised as ours: follow stays engaged.
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
    grow(0, 2000)
    expect(p.el.scrollTop).toBe(1400)
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
  })

  it('a pin whose scroll event arrives LATER (async, as browsers do) does not detach', () => {
    // Regression: browsers dispatch `scroll` on the next frame, not synchronously
    // inside the scrollTop assignment. The old implementation used a synchronous
    // boolean flag, so every streaming pin looked like a user scroll and follow
    // died mid-answer. The pin record must absorb the late event.
    render(<Driver contentKey={0} />)
    const p = panels[0]
    // Grow the content: the ResizeObserver pins to the bottom.
    grow(0, 2000)
    expect(p.el.scrollTop).toBe(1400)
    // Simulate the browser's deferred scroll event for that pin.
    act(() => p.el.dispatchEvent(new Event('scroll')))
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
    // Follow must still be live: the next growth pins again.
    grow(0, 2600)
    expect(p.el.scrollTop).toBe(2000)
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
  })

  it('a real user scroll right after a pin still detaches', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    grow(0, 2000) // pin to 1400
    act(() => p.setTop(900)) // user scrolls up
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('true')
    grow(0, 3000)
    expect(p.el.scrollTop).toBe(900)
  })

  it('absorbs >20 rapid streaming pins before a deferred scroll event arrives', () => {
    render(<Driver contentKey={0} />)
    const p = panels[0]
    act(() => p.setTop(400)) // at bottom
    // 25 rapid pins in one burst (previously evicted after 8 and falsely detached).
    for (let i = 1; i <= 25; i++) {
      grow(0, 1000 + i * 100)
    }
    // Deferred scroll event for the first pin (top = 500) arrives now.
    act(() => {
      p.el.scrollTop = 500
      p.el.dispatchEvent(new Event('scroll'))
    })
    expect((screen.getByTestId('detached') as HTMLElement).textContent).toBe('false')
    grow(0, 4000)
    expect(p.el.scrollTop).toBe(3400)
  })
})
