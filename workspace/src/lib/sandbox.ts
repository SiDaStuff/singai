// The native app serves only the fixed sandbox bootstrap on a separate
// protocol. A normal web document also has its own CSP, unlike srcdoc.
export function sandboxUrl(): string {
  if ('__TAURI_INTERNALS__' in window && location.hostname === 'tauri.localhost') {
    return `${location.protocol}//sing-sandbox.localhost/`
  }
  if (location.protocol === 'tauri:') return 'sing-sandbox://localhost/'
  return new URL('/sandbox/index.html', location.href).href
}

export function connectSandbox(frame: HTMLIFrameElement, receive: (data: unknown) => void): MessagePort {
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = event => receive(event.data)
  // Opaque frames require '*'. Bind the channel only to this frame, once,
  // before transferring any document or tool input through the private port.
  frame.contentWindow!.postMessage('sing-sandbox', '*', [port2])
  return port1
}
