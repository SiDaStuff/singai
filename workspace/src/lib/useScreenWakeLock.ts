import { useEffect } from 'react'

type WakeLockSentinelLike = {
  released?: boolean
  release: () => Promise<void>
  addEventListener?: (type: 'release', listener: () => void) => void
}

type WakeLockLike = { request: (type: 'screen') => Promise<WakeLockSentinelLike> }

/** Keep the display awake for the duration of an active assistant response. */
export function useScreenWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || typeof document === 'undefined' || typeof navigator === 'undefined') return
    const wakeLock = (navigator as Navigator & { wakeLock?: WakeLockLike }).wakeLock
    if (!wakeLock) return

    let disposed = false
    let requesting = false
    let sentinel: WakeLockSentinelLike | null = null

    const release = () => {
      const current = sentinel
      sentinel = null
      if (current && !current.released) void current.release().catch(() => undefined)
    }

    const request = async () => {
      if (disposed || requesting || document.visibilityState !== 'visible') return
      if (sentinel && !sentinel.released) return
      requesting = true
      try {
        const next = await wakeLock.request('screen')
        if (disposed || document.visibilityState !== 'visible') {
          await next.release().catch(() => undefined)
          return
        }
        sentinel = next
        next.addEventListener?.('release', () => {
          if (sentinel === next) sentinel = null
        })
      } catch {
        // Wake Lock is optional and can be denied by the browser or host.
      } finally {
        requesting = false
      }
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void request()
      else release()
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    void request()
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
      release()
    }
  }, [active])
}
