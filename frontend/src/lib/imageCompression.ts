//! Client-side attachment compression.
//!
//! Images are re-encoded with the browser's native codecs (`canvas.toBlob` /
//! `createImageBitmap`) so a large photo or screenshot shrinks dramatically
//! before it is base64-expanded and sent. This is the fastest possible path —
//! it uses the browser's built-in, hardware-accelerated encoders rather than a
//! JS codec, and runs before the payload is serialized (so the network never
//! carries the oversized original).
//!
//! Nothing is persisted. Text/code files are never compressed (compression would
//! make them unreadable to the model); they are passed through untouched.
//!
//! The backend still independently validates MIME + decoded size; this is purely
//! a speed/size optimization on the client.

import { MAX_FILE_BYTES, MAX_TOTAL_BYTES } from './attachmentLimits'

/** Images larger than this trigger re-encode. Small images pass through. */
const IMAGE_COMPRESS_THRESHOLD = 1.5 * 1024 * 1024 // 1.5 MB

/** Longest edge after re-encode. Keeps vision models useful at far lower bytes. */
const IMAGE_MAX_EDGE = 2048

/** JPEG/WebP quality for re-encode (0–1). 0.82 is visually near-lossless. */
const IMAGE_QUALITY = 0.82

/** MIME types that can be safely re-encoded with `canvas.toBlob`. Animated GIFs
 *  and SVGs are NOT re-encoded (would lose animation / vector fidelity). */
const REENCODABLE: Record<string, string> = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/png': 'image/png',
  'image/webp': 'image/webp',
}

export interface CompressResult {
  /** The (possibly re-encoded) blob to upload. */
  blob: Blob
  /** Final MIME type (may differ from the source, e.g. png → jpeg). */
  mime: string
  /** Final byte size. */
  size: number
  /** Whether anything changed (re-encoded). */
  changed: boolean
}

/**
 * Compress one image blob quickly using the browser's native canvas encoder.
 * Returns the original blob unchanged when compression is not applicable
 * (SVG, GIF, already-small, unsupported MIME) or when it would not shrink it.
 */
export async function compressImage(
  file: Blob,
  mime: string,
): Promise<CompressResult> {
  const passthrough: CompressResult = {
    blob: file,
    mime,
    size: file.size,
    changed: false,
  }
  // Only re-encode raster image types that `canvas.toBlob` supports.
  const targetMime = REENCODABLE[mime.toLowerCase()]
  if (!targetMime) return passthrough
  if (file.size <= IMAGE_COMPRESS_THRESHOLD) return passthrough

  try {
    // `createImageBitmap` decodes off the main thread in most browsers (fast).
    const bitmap = await createImageBitmap(file)
    const { width, height } = bitmap
    const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(width, height))
    const outW = Math.max(1, Math.round(width * scale))
    const outH = Math.max(1, Math.round(height * scale))

    const canvas = document.createElement('canvas')
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      bitmap.close()
      return passthrough
    }
    // White background so transparent PNG→JPEG has no black boxes; harmless for
    // opaque PNG/WebP.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, outW, outH)
    ctx.drawImage(bitmap, 0, 0, outW, outH)
    bitmap.close()

    const outBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, targetMime, IMAGE_QUALITY),
    )
    if (!outBlob) return passthrough
    // Only accept the re-encode if it actually shrank the file.
    if (outBlob.size >= file.size) return passthrough
    return { blob: outBlob, mime: targetMime, size: outBlob.size, changed: true }
  } catch {
    // Any decode/encode failure → send the original (never block the upload).
    return passthrough
  }
}

/**
 * Fast pre-flight: does this attachment set need compression or trimming to fit
 * the upload budget? Used to decide whether to run the (async) compression pass.
 */
export function needsCompression(
  sizes: number[],
  total: number,
): boolean {
  if (total > MAX_TOTAL_BYTES) return true
  return sizes.some((s) => s > MAX_FILE_BYTES)
}
