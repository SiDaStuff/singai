import { useSyncExternalStore } from 'react'

// A packaged WebView loads a single local document. Keep its in-document
// links, including Android's native Back handling, independent of web hosting.
export function pageHref(path: string) {
  return '__TAURI_INTERNALS__' in window ? '#' + path : path
}

export function pageUrl(): URL {
  const url = new URL(window.location.href)
  // Import old bookmarks and emailed links without treating arbitrary anchors
  // or absolute URLs as navigation targets.
  const legacy = /^#(\/(?:[a-z-]+\/?)?)(?:\?(.*))?$/.exec(url.hash)
  if (legacy && (url.pathname === '/' || url.pathname === '/index.html' || '__TAURI_INTERNALS__' in window)) {
    url.pathname = legacy[1]
    url.hash = ''
    if (legacy[2]) url.search = legacy[2]
  }
  // Recovery tokens belong in the fragment so they stay out of host logs
  // even after a refresh. Accept query links as well as the original format.
  if (/^\/(verify-email|reset-password)\/?$/.test(url.pathname) && url.searchParams.has('token')) {
    url.hash = new URLSearchParams({ token: url.searchParams.get('token')! }).toString()
    url.searchParams.delete('token')
  }
  return url
}

export function emailToken() {
  return new URLSearchParams(pageUrl().hash.slice(1)).get('token') ?? ''
}

function subscribe(change: () => void) {
  const update = () => {
    const url = pageUrl()
    if (!('__TAURI_INTERNALS__' in window) && url.href !== window.location.href) {
      window.history.replaceState(window.history.state, '', url)
    }
    change()
  }
  window.addEventListener('popstate', update)
  window.addEventListener('hashchange', update)
  window.addEventListener('sing:navigate', update)
  update()
  return () => {
    window.removeEventListener('popstate', update)
    window.removeEventListener('hashchange', update)
    window.removeEventListener('sing:navigate', update)
  }
}

export function usePageUrl() {
  const href = useSyncExternalStore(subscribe, () => pageUrl().href)
  return new URL(href)
}

export function navigate(path: string) {
  const href = pageHref(path)
  if (href.startsWith('#')) {
    window.location.hash = href
    return
  }
  if (window.location.href === new URL(href, window.location.href).href) return
  window.history.pushState(null, '', href)
  window.dispatchEvent(new Event('sing:navigate'))
}

export function clearChatParams() {
  const url = pageUrl()
  url.searchParams.delete('conv')
  url.searchParams.delete('prompt')
  window.history.replaceState(window.history.state, '', pageHref(url.pathname + url.search + url.hash))
  window.dispatchEvent(new Event('sing:navigate'))
}
