// The detached preview wrapper contains inert text plus this fixed script.
const frame = document.querySelector('iframe[data-sandbox]')
if (frame && !window.opener) {
  frame.onload = () => {
    frame.onload = null
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = ({ data }) => {
      if (data === 'ready') port1.postMessage({ type: 'preview', html: document.getElementById('source').textContent })
    }
    frame.contentWindow.postMessage('sing-sandbox', '*', [port2])
  }
  frame.src = frame.dataset.sandbox
}
