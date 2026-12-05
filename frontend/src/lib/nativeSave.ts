// Native save / clipboard bridge for the Tauri shell (desktop + Android).
//
// The webview's own download and clipboard paths are unreliable in a Tauri
// shell: `a[download]` clicks are handled by wry's silent download handler
// (WebView2 downloads with no UI at all, so the button appears to do
// nothing), and `window.open`-based fallbacks are denied outright. Android's
// WebView has no async ClipboardImage support either. So in the Tauri shell
// every save/copy goes through real native commands instead:
//
//   * `save_data_file`          — OS save dialog (ACTION_CREATE_DOCUMENT on
//                                 Android) + native file write (content:// safe).
//   * `copy_image_to_clipboard` — raw RGBA → OS clipboard via the clipboard
//                                 plugin (desktop; unsupported on Android).
//
// In the plain browser everything falls back to standard web APIs, so the
// same components work in both. `isTauriShell` mirrors lib/externalLinks.ts.

function isTauriShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export type SaveResult = 'saved' | 'cancelled' | 'failed'
export type CopyResult = 'copied' | 'unsupported' | 'failed'

/** Encode bytes as base64 without blowing the argument stack (chunked). */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** Fetch any src (data:, blob:, or URL) and return its bytes + the data-URL
 *  prefix metadata. Tries without credentials first, then with them (media
 *  endpoints may require the session). */
async function fetchSourceBytes(src: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string }> {
  let res: Response | null = null
  try {
    res = await fetch(src, { credentials: 'omit' })
    if (!res.ok) res = null
  } catch {
    res = null
  }
  if (!res) {
    res = await fetch(src, { credentials: 'include' })
  }
  if (!res.ok) throw new Error(`could not read the image source (${res.status})`)
  const blob = await res.blob()
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return { bytes, mime: blob.type || 'application/octet-stream' }
}

/** Decode a data: URL into bytes (no network round-trip). */
function dataUrlToBytes(src: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const comma = src.indexOf(',')
  const header = src.slice(0, comma)
  const mime = /^data:([^;,]+)/.exec(header)?.[1] ?? 'application/octet-stream'
  const b64 = src.slice(comma + 1)
  const binary = atob(b64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return { bytes, mime }
}

/** Save `content` as `filename` via the native save dialog (Tauri shell) or a
 *  plain anchor download (browser). Returns how it ended so callers can toast. */
export async function saveTextFile(
  content: string,
  filename: string,
  mime = 'text/plain',
): Promise<SaveResult> {
  const name = filename.split(/[\\/]/).pop() || filename
  if (isTauriShell()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const bytes = new TextEncoder().encode(content)
      const saved = await invoke<boolean>('save_data_file', {
        name,
        dataBase64: bytesToBase64(bytes),
      })
      return saved ? 'saved' : 'cancelled'
    } catch (e) {
      console.error('save_data_file failed:', e)
      return 'failed'
    }
  }
  try {
    const blob = new Blob([content], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return 'saved'
  } catch {
    return 'failed'
  }
}

/** Save an image source (data:/blob:/URL) as `filename`. In the Tauri shell
 *  this opens the native save dialog; in the browser it falls back to the
 *  anchor-download flow (with the same CORS fallback the old helper had). */
export async function saveImageSource(src: string, filename: string): Promise<SaveResult> {
  const name = filename.split(/[\\/]/).pop() || filename
  if (isTauriShell()) {
    try {
      const { bytes } = src.startsWith('data:') ? dataUrlToBytes(src) : await fetchSourceBytes(src)
      const { invoke } = await import('@tauri-apps/api/core')
      const saved = await invoke<boolean>('save_data_file', { name, dataBase64: bytesToBase64(bytes) })
      return saved ? 'saved' : 'cancelled'
    } catch (e) {
      console.error('save_data_file failed:', e)
      // Last resort in the shell: try the webview download path (it may work on
      // platforms where wry shows its own download UI).
      try {
        const a = document.createElement('a')
        a.href = src
        a.download = name
        document.body.appendChild(a)
        a.click()
        a.remove()
        return 'saved'
      } catch {
        return 'failed'
      }
    }
  }
  // Web: data URLs download directly; remote sources are fetched to a blob
  // first (CORS-blocked fetches degrade to opening in a new tab).
  if (!src.startsWith('data:')) {
    try {
      const { bytes, mime } = await fetchSourceBytes(src)
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      return 'saved'
    } catch {
      try {
        window.open(src, '_blank', 'noopener')
        return 'saved'
      } catch {
        return 'failed'
      }
    }
  }
  try {
    const a = document.createElement('a')
    a.href = src
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    return 'saved'
  } catch {
    return 'failed'
  }
}

/** Decode an image source into raw RGBA so the native clipboard API can take
 *  it. Data:/blob: sources are same-origin, so the canvas stays untainted. */
async function imageToRgba(src: string): Promise<{ rgba: string; width: number; height: number }> {
  const blob = src.startsWith('data:')
    ? new Blob([dataUrlToBytes(src).bytes])
    : await (await fetch(src, { credentials: 'omit' })).blob()
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('canvas 2d unavailable')
    ctx.drawImage(bitmap, 0, 0)
    const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data
    const copy = new Uint8Array(new ArrayBuffer(data.byteLength))
    copy.set(data)
    return {
      rgba: bytesToBase64(copy),
      width: bitmap.width,
      height: bitmap.height,
    }
  } finally {
    bitmap.close()
  }
}

/** Copy an image source to the OS clipboard. Tauri desktop uses the native
 *  clipboard (RGBA); Android's clipboard cannot hold images, so it reports
 *  `unsupported`. The browser uses the async ClipboardItem API. */
export async function copyImageSource(src: string): Promise<CopyResult> {
  if (isTauriShell()) {
    try {
      const { rgba, width, height } = await imageToRgba(src)
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('copy_image_to_clipboard', { rgba, width, height })
      return 'copied'
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('copy_image_to_clipboard failed:', e)
      return /not supported|unsupported/i.test(msg) ? 'unsupported' : 'failed'
    }
  }
  try {
    const blob = src.startsWith('data:')
      ? new Blob([dataUrlToBytes(src).bytes])
      : await (await fetch(src, { credentials: 'omit' })).blob()
    await navigator.clipboard?.write([new ClipboardItem({ [blob.type || 'image/png']: blob })])
    return 'copied'
  } catch {
    return 'failed'
  }
}
