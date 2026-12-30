import worker from './pythonWorker.js?raw'
import type { PythonFile } from './pythonFiles'
import { connectSandbox, sandboxUrl } from './sandbox'

const files = ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']
interface PythonInput {
  code: string
  packages: string[]
  timeoutSeconds: number
  warnings?: string[]
  files: PythonFile[]
  artifacts: Record<string, string>
}

/** Each call owns a fresh, opaque worker. Transfer local assets from the
 * WebView because Android worker fetches can bypass the native asset handler. */
export function runPython(input: PythonInput): Promise<unknown> {
  return new Promise(resolve => {
    const frame = document.createElement('iframe')
    const abort = new AbortController()
    let port: MessagePort | undefined
    let stage: 'opening' | 'loading' | 'starting' | 'installing' | 'running' = 'opening'
    let timer: ReturnType<typeof setTimeout>
    const finish = (result: unknown) => {
      if (abort.signal.aborted) return
      clearTimeout(timer)
      abort.abort()
      port?.close()
      frame.remove()
      resolve(result)
    }
    const fail = (error: string) => finish({ ok: false, error })
    const deadline = (ms: number, message: string) => {
      clearTimeout(timer)
      timer = setTimeout(() => fail(message), ms)
    }
    const load = async () => {
      stage = 'loading'
      deadline(60_000, 'Could not load the Python runtime files in 60s. Check the connection or app installation.')
      try {
        const runtime = Object.fromEntries(await Promise.all(files.map(async name => {
          const response = await fetch(`/runtime/python/${name}`, { signal: abort.signal })
          if (!response.ok) throw new Error(`Failed to load Python asset ${name} (${response.status})`)
          const bytes = await response.arrayBuffer()
          // SPA fallbacks can return index.html with HTTP 200 for missing assets.
          if (!bytes.byteLength || /^\s*(?:<!doctype html|<html)/i.test(new TextDecoder().decode(bytes.slice(0, 100)))) {
            throw new Error(`Python runtime file ${name} is missing or invalid`)
          }
          return [name, bytes] as const
        })))
        if (abort.signal.aborted) return
        stage = 'starting'
        deadline(45_000, 'The Python interpreter could not start in 45s')
        port?.postMessage({ type: 'python', worker, input: { ...input, runtime } }, [...Object.values(runtime), ...input.files.map(file => file.bytes.buffer as ArrayBuffer)])
      } catch (error) { if (!abort.signal.aborted) fail(String(error)) }
    }
    const receive = (data: unknown) => {
      if (data === 'ready' && stage === 'opening') return void load()
      if (data === 'installing' && stage === 'starting') {
        stage = 'installing'
        deadline(60_000, `Python package setup exceeded 60s (${input.packages.join(', ')}). Check the connection or run without packages.`)
        return
      }
      if (data && typeof data === 'object' && 'ready' in data && (stage === 'starting' || stage === 'installing')) {
        stage = 'running'
        deadline(input.timeoutSeconds * 1000, `Python exceeded its ${input.timeoutSeconds}s execution limit`)
        return
      }
      if (data && typeof data === 'object' && 'ok' in data) finish(data)
    }
    frame.hidden = true
    frame.title = 'Python sandbox'
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.referrerPolicy = 'no-referrer'
    frame.onload = () => {
      if (port || abort.signal.aborted) return
      try {
        port = connectSandbox(frame, receive)
        port.onmessageerror = () => fail('Could not read the Python sandbox response')
      } catch (error) { fail(String(error)) }
    }
    frame.onerror = () => fail('Could not open the Python sandbox')
    deadline(15_000, 'The Python sandbox did not open. Reload the app and check the installed version.')
    frame.src = sandboxUrl()
    document.body.append(frame)
  })
}
