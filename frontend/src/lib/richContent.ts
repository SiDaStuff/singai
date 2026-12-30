import { createContext } from 'react'

export const RichContent = createContext<{ accountId?: string; conversationId?: string; revision?: number; previewFile?: (name: string) => (() => void) | undefined }>({})

export function localReference(source: string) {
  const match = /^#(artifact|attachment)\/(.+)$/.exec(source)
  if (!match) return
  try { return { kind: match[1], name: decodeURIComponent(match[2]) } } catch { return }
}

export function externalSource(source: string) {
  try {
    const url = new URL(source)
    if (url.protocol === 'https:' && !url.username && !url.password) return url
  } catch { /* A relative or malformed URL is not an external preview. */ }
}

