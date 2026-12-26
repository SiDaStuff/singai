import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TurnSegment } from '../activity'
import { trackToolDrafts } from '../toolDrafts'
import { trackToolDrafts as desktopDrafts } from '../../../../workspace/src/lib/toolDrafts'

afterEach(() => vi.useRealTimers())

for (const [surface, track] of [['web', trackToolDrafts], ['workspace', desktopDrafts]] as const) {
  describe(`${surface} tool argument progress`, () => {
    it('preserves row order and timers for identical calls, even when execution starts in reverse order', () => {
      vi.useFakeTimers({ now: 1000 })
      let steps: TurnSegment[] = []
      const drafts = track(fn => { steps = fn(steps) }, () => true)
      const name = 'create_artifact'
      drafts.record({ index: 0, name })
      drafts.record({ index: 0, name, id: 'a', file: 'notes.md', lines: 1 })
      vi.advanceTimersByTime(500)
      drafts.record({ index: 1, name, id: 'b', file: 'notes.md', lines: 8 })
      drafts.record({ index: 1, name, id: 'b', lines: 9 })
      drafts.take({ id: 'b', name, status: 'start' }, 'tool-b')
      vi.advanceTimersByTime(100)
      expect(steps).toEqual([
        expect.objectContaining({ id: 'draft-0', label: 'Creating notes.md', detail: '1 line', startedAt: 1000 }),
        expect.objectContaining({ id: 'tool-b', label: 'Creating notes.md', detail: '9 lines', startedAt: 1500 }),
      ])
      drafts.record({ index: 0, id: 'a', name, cancelled: true })
      expect(steps).toEqual([expect.objectContaining({ id: 'tool-b' })])
    })

    it('does not revive a stopped turn or consume a newer preview on late cancellation', () => {
      vi.useFakeTimers()
      let steps: TurnSegment[] = []
      const drafts = track(fn => { steps = fn(steps) }, () => true)
      const edit = { name: 'edit_file', index: 0, id: 'live', file: 'a.rs' }
      drafts.record(edit)
      drafts.record({ ...edit, lines: 2 })
      drafts.record({ ...edit, id: 'stale', cancelled: true })
      expect(steps).toHaveLength(1)
      drafts.clear()
      drafts.record({ name: 'generate_image', index: 0 })
      vi.advanceTimersByTime(200)
      expect(steps).toEqual([expect.objectContaining({ label: 'Generating image', detail: undefined })])
      drafts.clear()
      expect(steps).toEqual([])
    })
  })
}
