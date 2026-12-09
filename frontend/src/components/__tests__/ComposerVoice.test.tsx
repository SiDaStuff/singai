import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../Composer'
import { Composer as WorkspaceComposer } from '../../../../workspace/src/components/Composer'

let stopTrack: ReturnType<typeof vi.fn>
beforeEach(() => {
  stopTrack = vi.fn()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }) } })
  vi.stubGlobal('MediaRecorder', class {
    mimeType = 'audio/webm'
    onstop?: () => void
    ondataavailable?: (event: { data: Blob }) => void
    start() { this.ondataavailable?.({ data: new Blob(['audio'], { type: this.mimeType }) }) }
    stop() { this.onstop?.() }
  })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

for (const [name, ChatComposer] of [['web', Composer], ['workspace', WorkspaceComposer]] as const) {
  describe(`${name} voice recording`, () => {
    function mount(onTranscribe?: (audio: Blob, mime: string) => Promise<string>) {
      render(<ChatComposer models={[{ id: 1, full_id: 'auto', display_name: 'auto' }]} model="auto" onModelChange={() => {}} onSend={() => {}} onStop={() => {}} streaming={false} limits={null} onTranscribe={onTranscribe} />)
      fireEvent.click(screen.getByTestId('mic-button'))
    }

    it('describes attachment mode honestly and attaches the stopped recording', async () => {
      mount()
      await screen.findByTitle('Stop recording and attach the audio')
      expect(screen.getByTestId('mic-recording-time')).toHaveAttribute('title', 'Recording — press the stop button to attach the audio')
      fireEvent.click(screen.getByTestId('mic-button'))
      await screen.findByTestId('composer-attachment')
      expect(stopTrack).toHaveBeenCalledOnce()
    })

    it('describes transcription mode and inserts the transcript for review', async () => {
      const transcribe = vi.fn().mockResolvedValue('spoken words')
      mount(transcribe)
      await screen.findByTitle('Stop recording and transcribe')
      expect(screen.getByTestId('mic-recording-time')).toHaveAttribute('title', 'Recording — press the stop button to transcribe')
      fireEvent.click(screen.getByTestId('mic-button'))
      await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('spoken words'))
      expect(transcribe).toHaveBeenCalledWith(expect.any(Blob), 'audio/webm')
      expect(screen.queryByTestId('composer-attachment')).not.toBeInTheDocument()
      expect(stopTrack).toHaveBeenCalledOnce()
    })
  })
}
