import { useEffect, useState } from 'react'
import { Download, Copy, ZoomIn, ZoomOut, X, ChevronLeft, ChevronRight, Equal } from 'lucide-react'

interface ImageLightboxProps {
  /** Image sources (data URLs / object URLs) to display. */
  images: string[]
  /** Index to open at. */
  initialIndex: number
  onClose: () => void
}

/** Full-screen image viewer with zoom, download, copy and prev/next navigation.
 *  Local-only; never touches the server. Renders one image at a time so it never
 *  loads every historical image into memory simultaneously. */
export function ImageLightbox({ images, initialIndex, onClose }: ImageLightboxProps) {
  const [idx, setIdx] = useState(initialIndex)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowRight') setIdx((i) => (i + 1) % images.length)
      else if (e.key === 'ArrowLeft') setIdx((i) => (i - 1 + images.length) % images.length)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, images.length])

  const src = images[idx]
  const zoomBy = (d: number) => setZoom((z) => Math.min(5, Math.max(0.5, z + d)))

  const copyImage = async () => {
    try {
      const blob = await (await fetch(src)).blob()
      await navigator.clipboard?.write([new ClipboardItem({ [blob.type]: blob })])
    } catch {
      /* clipboard may be unavailable */
    }
  }

  const download = () => {
    const a = document.createElement('a')
    a.href = src
    a.download = `sing-ai-image-${idx + 1}.png`
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  return (
    <div className="safe-overlay fixed inset-0 z-50 flex flex-col bg-black/90" role="dialog" aria-modal="true" aria-label="Image viewer">
      {/* Toolbar */}
      <div className="flex items-center justify-between px-4 py-2 text-white/90">
        <span className="text-sm">
          {idx + 1} / {images.length}
        </span>
        <div className="flex items-center gap-1">
          <button onClick={() => zoomBy(-0.25)} title="Zoom out" className="rounded p-2 hover:bg-white/10"><ZoomOut size={18} /></button>
          <button onClick={() => setZoom(1)} title="Reset zoom" className="rounded p-2 hover:bg-white/10"><Equal size={16} /></button>
          <button onClick={() => zoomBy(0.25)} title="Zoom in" className="rounded p-2 hover:bg-white/10"><ZoomIn size={18} /></button>
          <span className="mx-1 text-xs text-white/60">{Math.round(zoom * 100)}%</span>
          <button onClick={() => void copyImage()} title="Copy image" className="rounded p-2 hover:bg-white/10"><Copy size={18} /></button>
          <button onClick={download} title="Download" className="rounded p-2 hover:bg-white/10"><Download size={18} /></button>
          <button onClick={onClose} title="Close" className="rounded p-2 hover:bg-white/10"><X size={20} /></button>
        </div>
      </div>

      {/* Stage */}
      <div className="relative flex-1 overflow-hidden">
        {images.length > 1 && (
          <>
            <button
              onClick={() => setIdx((i) => (i - 1 + images.length) % images.length)}
              className="absolute left-2 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/50 p-2 text-white hover:bg-black/70"
              title="Previous"
            >
              <ChevronLeft size={22} />
            </button>
            <button
              onClick={() => setIdx((i) => (i + 1) % images.length)}
              className="absolute right-2 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/50 p-2 text-white hover:bg-black/70"
              title="Next"
            >
              <ChevronRight size={22} />
            </button>
          </>
        )}
        <div className="flex h-full w-full items-center justify-center overflow-auto p-6">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt="Preview"
            className="max-h-full max-w-full object-contain transition-transform"
            style={{ transform: `scale(${zoom})` }}
            draggable={false}
          />
        </div>
      </div>
    </div>
  )
}