// Streaming performance helpers (streaming optimization milestone).
//
// Two primitives reduce the work done on every streamed delta:
//
//   1. `createLatestThrottle(ms)` — trailing-edge throttle: many rapid
//      `schedule(fn)` calls coalesce into at most one `fn()` per window, and the
//      fired `fn()` reads the LATEST closure state (the caller's accumulated
//      content), so a burst of deltas → one UI update with the newest text.
//
//   2. `createCoalescedPersist(write, ms)` — single-in-flight, order-preserving
//      scheduler for IndexedDB writes. Coalesces pending snapshots (only the
//      newest is ever written) and never lets two writes overlap, so an older
//      snapshot can never persist after a newer one. `flush(content)` guarantees
//      exactly that snapshot lands (drain) before resolving, for terminal paths.
//
// No content is read or logged here; messages are opaque strings passed to the
// callbacks.

export interface LatestThrottle {
  /** Coalesce a new update; the most recent scheduled function fires once per
   *  window, reading the latest state at fire time. */
  schedule(fn: () => void): void
  /** Cancel any pending run. */
  stop(): void
}

export function createLatestThrottle(ms: number): LatestThrottle {
  let timer: ReturnType<typeof setTimeout> | null = null
  let next: (() => void) | null = null

  return {
    schedule(fn: () => void): void {
      next = fn
      if (timer) return // already scheduled; the newest fn fires when the timer pops
      timer = setTimeout(() => {
        timer = null
        const run = next
        next = null
        run?.()
      }, ms)
    },
    stop(): void {
      if (timer) clearTimeout(timer)
      timer = null
      next = null
    },
  }
}

export type PersistWrite = (content: string) => Promise<void>

export interface CoalescedPersist {
  /** Record the latest content; persistence is scheduled (coalesced, ≤1 in flight). */
  schedule(content: string): void
  /** Persist exactly `content` now and resolve once it has landed (drain). */
  flush(content: string): Promise<void>
  /** The last content actually handed to `write` (for redundant-final detection). */
  lastPersisted: string
  /** True if there is unsaved content queued or a write in flight. */
  dirty(): boolean
  /** Cancel pending timers / clear state (turn end). */
  dispose(): void
}

export function createCoalescedPersist(write: PersistWrite, flushIntervalMs = 500): CoalescedPersist {
  // Monotonic generation: each schedule/flush captures the newest content gen it
  // is responsible for. A flush resolves only after a pump has persisted content
  // at least as new, so concurrent flushes all settle and ordering is newest-wins.
  let latest: { content: string; gen: number } | null = null
  let writing = false
  let scheduled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastGen = 0 // last flush/schedule call sequence
  let lastPersistedGen = 0 // gen of the most recent content handed to write()
  let lastPersistedValue = ''
  let lastPersistedError: unknown = null
  // Persisted status for a failed generation must be scoped to that generation;
  // a later successful retry should not keep rejecting older/new flush waiters.
  let failedGeneration = 0
  // Concurrent flush waiters, keyed by the generation they must see persisted.
  let waiters: Array<{ gen: number; resolve: () => void; reject: (error: unknown) => void }> = []

  async function pump(): Promise<void> {
    while (latest !== null) {
      const item = latest
      latest = null
      writing = true
      try {
        await write(item.content)
        lastPersistedGen = item.gen
        lastPersistedValue = item.content
        lastPersistedError = null
        failedGeneration = 0
      } catch (error) {
        // Keep the queue drainable but remember that this snapshot was not durable.
        lastPersistedGen = item.gen
        failedGeneration = item.gen
        lastPersistedError = error
      } finally {
        writing = false
      }
      drainWaiters()
    }
    drainWaiters()
  }

  function drainWaiters(): void {
    if (waiters.length === 0) return
    const settled = waiters.filter((w) => w.gen <= lastPersistedGen)
    if (settled.length === 0) return
    waiters = waiters.filter((w) => w.gen > lastPersistedGen)
    for (const w of settled) {
      if (failedGeneration === w.gen) w.reject(lastPersistedError)
      else w.resolve()
    }
  }

  function scheduleLater(): void {
    if (scheduled || writing) return
    scheduled = true
    timer = setTimeout(() => {
      scheduled = false
      timer = null
      void pump()
    }, flushIntervalMs)
  }

  const control: CoalescedPersist = {
    lastPersisted: '',
    schedule(content: string): void {
      latest = { content, gen: ++lastGen }
      scheduleLater()
    },
    flush(content: string): Promise<void> {
      const gen = ++lastGen
      latest = { content, gen }
      if (!writing) {
        // Force a drain now (cancel any pending trailing write first) so flush
        // resolves deterministically even if a timer was scheduled.
        if (timer) {
          clearTimeout(timer)
          timer = null
          scheduled = false
        }
        void pump()
      }
      // writing == true → pump() loops and drains `latest` (and our wait) after
      // the current write completes.
      return new Promise<void>((resolve, reject) => {
        if (latest === null && gen <= lastPersistedGen) {
          if (failedGeneration > 0 && failedGeneration === gen) reject(lastPersistedError)
          else resolve()
          return
        }
        waiters.push({ gen, resolve, reject })
        drainWaiters()
      })
    },
    dirty(): boolean {
      return latest !== null || writing
    },
    dispose(): void {
      if (timer) clearTimeout(timer)
      timer = null
      scheduled = false
    },
  }
  // `lastPersisted` reflects the most recent content written (live).
  Object.defineProperty(control, 'lastPersisted', {
    configurable: true,
    get: () => lastPersistedValue,
  })
  return control
}