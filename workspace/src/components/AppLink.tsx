import type { ComponentProps } from 'react'
import { navigate, pageHref } from '../lib/navigation'

export function AppLink({ href, onClick, ...props }: ComponentProps<'a'> & { href: string }) {
  return <a {...props} href={pageHref(href)} onClick={event => {
    onClick?.(event)
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey || props.target || props.download != null) return
    event.preventDefault()
    navigate(href)
  }} />
}
