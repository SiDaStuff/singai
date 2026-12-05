import { useEffect, useState } from 'react'
import { Download, Copy, ZoomIn, ZoomOut, X, ChevronLeft, ChevronRight, Equal } from 'lucide-react'
import { copyImageSource, saveImageSource } from '../lib/nativeSave'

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
  const [busy, setBusy] = useState<'copy' | 'download' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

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

  const flash = (message: string) => {
    setNotice(message)
    setTimeout(() => setNotice(null), 2500)
  }

  const copyImage = async () => {
    if (busy) return
    setBusy('copy')
    try {
      const result = await copyImageSource(src)
      if (result === 'copied') flash('Image copied')
      else if (result === 'unsupported') flash('This device cannot copy images')
      else flash('Copy failed')
    } finally {
      setBusy(null)
    }
  }

  const download = async () => {
    if (busy) return
    setBusy('download')
    try {
      const result = await saveImageSource(src, `sing-ai-image-${idx + 1}.png`)
      if (result === 'cancelled') flash('Save cancelled')
      else if (result === 'failed') flash('Download failed')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="safe-overlay fixed inset-0 z-50 flex flex-col bg-black/90" role="dialog" aria-modal="true" aria-label="Image viewer">
      {/* Toolbar */}
      <div className="flex items-center justify-between px-4 py-2 text-white/90">
        <span className="text-sm">
          {idx + 1} / {images.length}
          {notice && <span className="ml-3 text-xs text-white/70">{notice}</span>}
        </span>
        <div className="flex items-center gap-1">
          <button onClick={() => zoomBy(-0.25)} title="Zoom out" className="rounded p-2 hover:bg-white/10"><ZoomOut size={18} /></button>
          <button onClick={() => setZoom(1)} title="Reset zoom" className="rounded p-2 hover:bg-white/10"><Equal size={16} /></button>
          <button onClick={() => zoomBy(0.25)} title="Zoom in" className="rounded p-2 hover:bg-white/10"><ZoomIn size={18} /></button>
          <span className="mx-1 text-xs text-white/60">{Math.round(zoom * 100)}%</span>
          <button onClick={() => void copyImage()} disabled={busy === 'copy'} title="Copy image" className="rounded p-2 hover:bg-white/10 disabled:opacity-50"><Copy size={18} /></button>
          <button onClick={() => void download()} disabled={busy === 'download'} title="Download" className="rounded p-2 hover:bg-white/10 disabled:opacity-50"><Download size={18} /></button>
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