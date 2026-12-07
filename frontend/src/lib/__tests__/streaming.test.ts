// Unit tests for the streaming performance helpers (delta batching + coalesced
// persistence). Verifies: many deltas → few UI calls; many snapshots → few,
// non-overlapping, order-preserving writes; flush persists exact final content;
// no overlap can write an older snapshot after a newer one.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createLatestThrottle, createCoalescedPersist } from '../streaming'

describe('createLatestThrottle', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('coalesces many calls into a single run per window, firing the latest', () => {
    const runs: number[] = []
    const t = createLatestThrottle(64)
    let value = 0
    for (let i = 1; i <= 5; i++) {
      value = i
      t.schedule(() => runs.push(value))
    }
    expect(runs).toHaveLength(0) // nothing fired yet
    vi.advanceTimersByTime(64)
    expect(runs).toEqual([5]) // one run, latest value
    vi.advanceTimersByTime(1000)
    expect(runs).toEqual([5]) // no extra runs
  })

  it('fires again for a new burst after the window', () => {
    const runs: number[] = []
    const t = createLatestThrottle(64)
    t.schedule(() => runs.push(1))
    vi.advanceTimersByTime(64)
    t.schedule(() => runs.push(2))
    vi.advanceTimersByTime(64)
    expect(runs).toEqual([1, 2])
  })

  it('stop cancels a pending run', () => {
    const runs: number[] = []
    const t = createLatestThrottle(64)
    t.schedule(() => runs.push(1))
    t.stop()
    vi.advanceTimersByTime(200)
    expect(runs).toEqual([])
  })
})

describe('createCoalescedPersist', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('coalesces many snapshots into few non-overlapping writes, latest wins', async () => {
    const written: string[] = []
    const p = createCoalescedPersist(async (c) => {
      written.push(c)
    }, 500)

    for (let i = 0; i < 10; i++) p.schedule(`snapshot-${i}`)
    // Nothing written before the window.
    expect(written).toHaveLength(0)
    vi.advanceTimersByTime(500)
    await Promise.resolve()
    // Only the latest was written, exactly once.
    expect(written).toEqual(['snapshot-9'])
    expect(p.lastPersisted).toBe('snapshot-9')
  })

  it('never lets an older snapshot land after a newer one (no overlap)', async () => {
    // Simulate a slow write: the first write takes longer than the interval, a
    // new snapshot arrives during it; the later write must be the newest.
    const releaseRef: { fn: (() => void) | null } = { fn: null }
    const log: string[] = []
    const p = createCoalescedPersist(
      (c) =>
        new Promise<void>((resolve) => {
          log.push(`start:${c}`)
          if (c === 'first') {
            releaseRef.fn = () => {
              log.push(`end:${c}`)
              resolve()
            }
          } else {
            log.push(`end:${c}`)
            resolve()
          }
        }),
      500,
    )

    p.schedule('first')
    vi.advanceTimersByTime(500)
    await Promise.resolve()
    expect(log).toContain('start:first') // first write in flight

    // Newer snapshot arrives while the first is in flight.
    p.schedule('newer')
    vi.advanceTimersByTime(500)
    // release the in-flight write; pump() then loops and writes the newest.
    releaseRef.fn?.()
    for (let i = 0; i < 10; i++) await Promise.resolve()
    // Order: newest started only after first finished.
    const endFirst = log.indexOf('end:first')
    const startNewer = log.indexOf('start:newer')
    expect(startNewer).toBeGreaterThan(endFirst)
    expect(p.lastPersisted).toBe('newer')
    expect(log.includes('end:newer')).toBe(true)
  })

  it('flush persists the exact final content even if a write is pending', async () => {
    const written: string[] = []
    const p = createCoalescedPersist(async (c) => {
      written.push(c)
    }, 5000)

    p.schedule('partial...')
    // No timer advanced; flush forces the final snapshot now.
    await p.flush('final-complete')
    expect(written).toContain('final-complete')
    expect(p.lastPersisted).toBe('final-complete')
    expect(p.dirty()).toBe(false)
  })

  it('flush after a queued snapshot writes the latest exactly once', async () => {
    const written: string[] = []
    const p = createCoalescedPersist(async (c) => {
      written.push(c)
    }, 5000)
    p.schedule('stale')
    p.schedule('newer')
    await p.flush('final')
    expect(written).toEqual(['final']) // coalesced to the final
  })

  it('multiple simultaneous flushes all settle (no orphaned resolver)', async () => {
    const written: string[] = []
    const p = createCoalescedPersist(async (c) => {
      written.push(c)
    }, 5000)
    // Two (or more) flush calls racing on the same persist (e.g. Stop + SSE
    // error callback). Every returned promise must resolve — none may hang.
    const f1 = p.flush('a')
    const f2 = p.flush('b') // racing second flush; f1's write starts immediately
    const results = await Promise.all([f1, f2])
    expect(results).toEqual([undefined, undefined])
    // Both batches persist, oldest first, newest last, never overlapping.
    expect(written).toEqual(['a', 'b'])
    expect(p.lastPersisted).toBe('b')
    expect(p.dirty()).toBe(false)
  })

  it('a second flush arriving during an active write still settles with newest content', async () => {
    const releaseRef: { fn: (() => void) | null } = { fn: null }
    const written: string[] = []
    const p = createCoalescedPersist(
      (c) =>
        new Promise<void>((resolve) => {
          if (c && written.length === 0) {
            // First write is slow / in flight; hold it until released.
            releaseRef.fn = () => {
              written.push(c)
              resolve()
            }
            return
          }
          written.push(c)
          resolve()
        }),
      500,
    )
    p.schedule('first-slow')
    vi.advanceTimersByTime(500)
    await Promise.resolve()
    // First write is now in flight (started) but not released.
    // A flush arrives while the write is active.
    const second = p.flush('second-newest')
    releaseRef.fn?.() // release the first write; pump() loops to write 'second-newest'
    await second
    expect(written).toContain('first-slow')
    expect(written).toContain('second-newest')
    expect(written[written.length - 1]).toBe('second-newest') // newer wins last
    expect(p.lastPersisted).toBe('second-newest')
  })

  it('a second flush during an active write settles with the pre-queued latest content', async () => {
    // Mirrors the real Stop path: deltas were scheduled, then flush(finalContent)
    // runs while an earlier throttled write is still in flight.
    const releaseRef: { fn: (() => void) | null } = { fn: null }
    const written: string[] = []
    const p = createCoalescedPersist(
      (c) =>
        new Promise<void>((resolve) => {
          if (c === 'first-slow') {
            releaseRef.fn = () => {
              written.push(c)
              resolve()
            }
            return
          }
          written.push(c)
          resolve()
        }),
      500,
    )
    // A throttled write is scheduled and starts.
    p.schedule('first-slow')
    vi.advanceTimersByTime(500)
    await Promise.resolve()
    // Newer deltas coalesce into the queue while the write is in flight.
    p.schedule('partial-1')
    p.schedule('partial-2')
    // Then a terminal flush(partial-2) fires the same latest content.
    const flushP = p.flush('partial-2')
    releaseRef.fn?.()
    await flushP
    // The latest partial content must have landed by the time flush resolves.
    expect(written).toContain('partial-2')
    expect(p.lastPersisted).toBe('partial-2')
  })

  it('newer snapshots always win even when an older flush races a newer one', async () => {
    const written: string[] = []
    const p = createCoalescedPersist(async (c) => {
      written.push(c)
    }, 500)
    // deltaWriter schedules; later a flush from an OLDER turn races a NEWER one.
    p.schedule('old-delta')
    // Two overlapping terminal flushes: the older turn's final and a newer turn.
    const fOld = p.flush('old-final') // gen N
    const fNew = p.flush('new-final') // gen N+1 (supersedes)
    await Promise.all([fOld, fNew])
    // The last persisted content must be the newest, never 'old-final'.
    expect(written[written.length - 1]).toBe('new-final')
    expect(p.lastPersisted).toBe('new-final')
  })

  it('a rejected IndexedDB write does not permanently stick the queue', async () => {
    const calls: string[] = []
    const releaseRef: { fn: (() => void) | null } = { fn: null }
    const p = createCoalescedPersist(
      (c: string) =>
        new Promise<void>((resolve, reject) => {
          calls.push(c)
          if (c === 'boom') {
            // First write is handed to write(), then rejects (quota error).
            releaseRef.fn = () => reject(new Error('quota exceeded'))
            return
          }
          resolve()
        }),
      500,
    )
    p.schedule('boom') // scheduled; a throttled write starts and will reject
    vi.advanceTimersByTime(500)
    await Promise.resolve()
    expect(calls).toContain('boom') // write('boom') genuinely in flight
    // Newer content arrives while 'boom' is still in flight and rejects.
    releaseRef.fn?.() // reject 'boom'
    const flushP = p.flush('after-boom')
    await expect(flushP).resolves.toBeUndefined()
    expect(calls).toContain('after-boom') // queue kept draining, no stuck
    expect(p.lastPersisted).toBe('after-boom')
    expect(p.dirty()).toBe(false)
  })

  it('a failed scheduled write rejects its flush but a later write can recover', async () => {
    const attempts: string[] = []
    const p = createCoalescedPersist(async (content) => {
      attempts.push(content)
      if (content === 'failure') throw new Error('quota exceeded')
    }, 500)

    await expect(p.flush('failure')).rejects.toThrow('quota exceeded')
    await expect(p.flush('recovered')).resolves.toBeUndefined()
    expect(attempts).toEqual(['failure', 'recovered'])
    expect(p.lastPersisted).toBe('recovered')
  })

  it('rejects every coalesced flush covered by a failed write', async () => {
    let releaseFirst!: () => void
    const failure = new Error('quota exceeded')
    const written: string[] = []
    const p = createCoalescedPersist((content) => {
      written.push(content)
      if (content === 'first') return new Promise<void>((resolve) => { releaseFirst = resolve })
      return Promise.reject(failure)
    })

    const first = p.flush('first')
    const skipped = p.flush('skipped')
    const latest = p.flush('latest')
    const settled = Promise.allSettled([first, skipped, latest])
    releaseFirst()

    expect(await settled).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ])
    expect(written).toEqual(['first', 'latest'])
    expect(p.lastPersisted).toBe('first')
    expect(p.dirty()).toBe(false)
  })

  it('a rejected write does not permanently stick the queue', async () => {
    const p = createCoalescedPersist(async () => {
      throw new Error('db closed')
    }, 500)
    await expect(p.flush('failme')).rejects.toThrow('db closed')
    expect(p.dirty()).toBe(false)
  })

})