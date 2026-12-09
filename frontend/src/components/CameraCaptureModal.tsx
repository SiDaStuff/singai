// Camera capture modal: requests camera permission, shows a live preview, and
// captures a still to a Blob. Desktop + mobile web; in the Tauri WebView the
// Android platform grants camera permission via the standard WebView prompt.
import { useEffect, useRef, useState } from 'react'
import { Camera, RefreshCw, X } from 'lucide-react'

interface CameraCaptureModalProps {
  open: boolean
  onClose: () => void
  /** Receives the captured still as a PNG Blob. */
  onCapture: (blob: Blob) => void
}

export function CameraCaptureModal({ open, onClose, onCapture }: CameraCaptureModalProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const sessionRef = useRef(0)
  const [error, setError] = useState<string | null>(null)
  const [facing, setFacing] = useState<'user' | 'environment'>('environment')

  const stopStream = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }

  useEffect(() => {
    if (!open) return
    const session = ++sessionRef.current
    const start = async () => {
      setError(null)
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        })
        if (session !== sessionRef.current) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        streamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          void videoRef.current.play().catch(() => undefined)
        }
      } catch (e) {
        if (session !== sessionRef.current) return
        const name = (e as DOMException)?.name
        if (name === 'NotAllowedError') setError('Camera permission was denied. Allow camera access and try again.')
        else if (name === 'NotFoundError') setError('No camera was found on this device.')
        else setError('Could not start the camera.')
      }
    }
    void start()
    return () => {
      ++sessionRef.current
      stopStream()
    }
  }, [open, facing])

  const capture = () => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas || video.videoWidth === 0) return
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(video, 0, 0)
    const session = sessionRef.current
    canvas.toBlob(
      (blob) => {
        if (session !== sessionRef.current) return
        ++sessionRef.current
        if (blob) onCapture(blob)
        stopStream()
        onClose()
      },
      'image/png',
      0.92,
    )
  }

  if (!open) return null
  return (
    <div className="safe-overlay fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/70 p-4" data-testid="camera-modal">
      <div className="my-auto max-h-full w-full max-w-lg overflow-y-auto rounded-2xl border border-surface-3 bg-surface-0 p-3 shadow-2xl">
        <div className="mb-2 flex items-center justify-between px-1">
          <span className="text-sm font-medium text-ink-800">Take a photo</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                ++sessionRef.current
                stopStream()
                setFacing((f) => (f === 'user' ? 'environment' : 'user'))
              }}
              title="Switch camera"
              aria-label="Switch camera"
              className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-lg p-1.5 text-ink-500 hover:bg-surface-2 hover:text-ink-800"
              data-testid="camera-switch"
            >
              <RefreshCw size={20} />
            </button>
            <button
              type="button"
              onClick={() => {
                ++sessionRef.current
                stopStream()
                onClose()
              }}
              className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-lg p-1.5 text-ink-500 hover:bg-surface-2 hover:text-ink-800"
              aria-label="Close camera"
            >
              <X size={16} />
            </button>
          </div>
        </div>
        {error ? (
          <div className="flex h-64 items-center justify-center rounded-xl bg-surface-1 px-4 text-center text-[12.5px] text-ink-500">
            {error}
          </div>
        ) : (
          <video
            ref={videoRef}
            playsInline
            muted
            className="h-[min(16rem,45dvh)] w-full rounded-xl bg-black object-contain"
            data-testid="camera-preview"
          />
        )}
        <div className="mt-3 flex justify-center">
          <button
            type="button"
            onClick={capture}
            disabled={!!error}
            className="inline-flex items-center gap-2 rounded-full bg-brand-600 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
            data-testid="camera-capture"
          >
            <Camera size={16} />
            Capture
          </button>
        </div>
        <canvas ref={canvasRef} hidden />
      </div>
    </div>
  )
}

/** A canvas snapshot helper shared with the mic recorder's waveform (unused
 *  there today) — kept minimal; not exported. */
