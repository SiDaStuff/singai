import { useEffect, useRef, useState } from 'react'
import { getAttachment } from './storage/attachments'

const EMPTY_IMAGES: string[] = []

/** Display persisted media only when its gallery approaches the viewport. Blob
 * URLs avoid base64 copies; every URL is released on chat switch/unmount. The
 * inference path still reads the canonical attachment independently. */
export function useStoredImages(
  accountId: string | undefined,
  mediaIds: string[] | undefined,
  suppliedImages: string[] | undefined,
  conversationId?: string,
) {
  const ref = useRef<HTMLDivElement>(null)
  const [images, setImages] = useState<string[]>(EMPTY_IMAGES)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    setImages(EMPTY_IMAGES)
    setLoading(false)
    if (!accountId || !mediaIds?.length || (suppliedImages?.length ?? 0) >= mediaIds.length) return
    const target = ref.current
    if (!target) return
    let cancelled = false
    let started = false
    const urls: string[] = []
    const load = async () => {
      if (started) return
      started = true
      setLoading(true)
      try {
        const restored = await Promise.all(mediaIds.map(async (id) => {
          const attachment = await getAttachment(accountId, id)
          if (cancelled || !attachment || (conversationId && attachment.conversationId !== conversationId)) return ''
          const url = URL.createObjectURL(attachment.blob)
          urls.push(url)
          return url
        }))
        if (!cancelled) setImages(restored)
      } catch {
        // Missing/corrupt media must never prevent the text from rendering.
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    let observer: IntersectionObserver | undefined
    if (typeof IntersectionObserver === 'undefined') {
      void load()
    } else {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer?.disconnect()
          void load()
        }
      }, { rootMargin: '300px' })
      observer.observe(target)
    }
    return () => {
      cancelled = true
      observer?.disconnect()
      urls.forEach((url) => URL.revokeObjectURL(url))
    }
  }, [accountId, mediaIds, suppliedImages, conversationId])
  return { ref, images: suppliedImages?.length && suppliedImages.length >= images.length ? suppliedImages : images, loading }
}
