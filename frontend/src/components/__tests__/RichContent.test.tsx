import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MarkdownImpl } from '../MarkdownImpl'
import { RichContent, externalSource, localReference } from '../../lib/richContent'
import { RichContent as WorkspaceContext } from '../../../../workspace/src/lib/richContent'
import { MarkdownImpl as WorkspaceMarkdown } from '../../../../workspace/src/components/MarkdownImpl'

describe('inline media references', () => {
  it('accepts exact local references and HTTPS sources without embedded credentials', () => {
    expect(localReference('#artifact/mix%2Fedited%20audio.mp3')).toEqual({ kind: 'artifact', name: 'mix/edited audio.mp3' })
    expect(localReference('#attachment/upload-id')).toEqual({ kind: 'attachment', name: 'upload-id' })
    expect(localReference('#artifact/%ZZ')).toBeUndefined()
    for (const source of ['javascript:alert(1)', 'data:text/html,example', 'file:///private', 'http://example.org', '//example.org', 'https://user:password@example.org/a.mp4']) expect(externalSource(source)).toBeUndefined()
    expect(externalSource('https://example.org/a.mp4')?.hostname).toBe('example.org')
  })

  for (const [surface, Context, Renderer] of [['web', RichContent, MarkdownImpl], ['workspace', WorkspaceContext, WorkspaceMarkdown]] as const) {
    it(surface + ' opens a real artifact through the existing scoped preview callback', () => {
      const open = vi.fn()
      render(<Context.Provider value={{ previewFile: name => name === 'mix/edited audio.mp3' ? open : undefined }}><Renderer content="[Listen to the result](#artifact/mix%2Fedited%20audio.mp3)" /></Context.Provider>)
      fireEvent.click(screen.getByRole('button', { name: 'Open artifact' }))
      expect(open).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('link')).toBeNull()
    })

    it(surface + ' loads remote media after a click and removes it when the source changes', () => {
      const view = render(<Renderer content="![Demo](https://example.org/demo.mp4)" />)
      expect(view.container.querySelector('iframe')).toBeNull()
      expect(view.container.querySelector('video')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Load video preview from example.org' }))
      const frame = screen.getByTitle('Demo')
      expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
      expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer')
      expect(frame).not.toHaveAttribute('srcdoc')
      view.rerender(<Renderer content="![New](https://example.org/new.mp3)" />)
      expect(view.container.querySelector('iframe')).toBeNull()
      expect(screen.getByRole('button', { name: 'Load audio preview from example.org' })).toBeInTheDocument()
    })

    it(surface + ' supports link cards and keeps remote page HTML inert', () => {
      const view = render(<Renderer content={'![Project](https://example.org/page "link")\n\n<script>alert(1)</script>'} />)
      expect(screen.getByRole('link', { name: 'Open Project' })).toHaveAttribute('href', 'https://example.org/page')
      expect(view.container.querySelector('iframe,script,img,video,audio')).toBeNull()
    })
  }
})
