import { useEffect, useRef, useState } from 'react'

export function useCopy(text: string) {
  const [label, setLabel] = useState('Copy')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const attempt = useRef(0)
  useEffect(() => () => {
    attempt.current++
    clearTimeout(timer.current)
  }, [])

  const copy = async () => {
    const current = ++attempt.current
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(text)
      if (current === attempt.current) setLabel('Copied')
    } catch {
      if (current === attempt.current) setLabel('Copy failed')
    }
    if (current === attempt.current) timer.current = setTimeout(() => setLabel('Copy'), 2300)
  }
  return { copy, copied: label === 'Copied', label }
}
