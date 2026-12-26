import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useChatUi } from '../lib/chatUi'

/** Let an outgoing block finish fading before unmounting. No repeated height
 * measurements during streaming, and no hidden Markdown tree for old turns. */
export function ActivityFold({ open, children }: { open: boolean; children: ReactNode }) {
  const { reduceMotion } = useChatUi()
  const ref = useRef<HTMLDivElement>(null)
  const [wasOpen, setWasOpen] = useState(open)
  const [leaving, setLeaving] = useState(false)
  const motion = !reduceMotion && typeof Element !== 'undefined' && !!Element.prototype.animate
    && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  if (wasOpen !== open) {
    setWasOpen(open)
    setLeaving(!open && motion)
  }
  const previous = useRef(open)
  useLayoutEffect(() => {
    const changed = previous.current !== open
    previous.current = open
    const el = ref.current
    if (!changed || !el || !motion) return
    const frames = [{ height: '0px', opacity: 0 }, { height: el.scrollHeight + 'px', opacity: 1 }]
    const anim = el.animate(open ? frames : frames.reverse(), { duration: open ? 165 : 145, easing: 'ease-out' })
    el.style.overflow = 'clip'
    anim.onfinish = () => {
      el.style.removeProperty('overflow')
      if (!open) setLeaving(false)
    }
    return () => {
      anim.onfinish = null
      anim.cancel()
      el.style.removeProperty('overflow')
    }
  }, [motion, open])
  return <div ref={ref} inert={!open} className="activity-fold">{(open || (motion && leaving)) && children}</div>
}
