import type { StreamUpdate, ToolActivity } from './api'
import { toolNarrative, type TurnSegment } from './activity'
import { createLatestThrottle } from './streaming'

type Progress = NonNullable<StreamUpdate['progress']>
type Draft = Progress & { startedAt: number }
type Apply = (update: (steps: TurnSegment[]) => TurnSegment[]) => void
const rowId = (index: number) => `draft-${index}`

export function lineCount(lines?: number) {
  return lines == null ? undefined : `${lines.toLocaleString()} ${lines === 1 ? 'line' : 'lines'}`
}

function row(draft: Draft): Extract<TurnSegment, { kind: 'activity' }> {
  const { index, name, file, query, command, lines, startedAt } = draft
  return {
    kind: 'activity', id: rowId(index), status: 'active', startedAt,
    label: toolNarrative(name, { name: file, path: file, query, command }),
    detail: lineCount(lines),
  }
}

/** Provider indexes exist before call IDs. Keep those rows in the live timeline
 * only, then replace their IDs in place when execution actually starts. */
export function trackToolDrafts(apply: Apply, current: () => boolean) {
  const pending = new Map<number, Draft>()
  const throttle = createLatestThrottle(64)
  const refresh = () => {
    if (!current() || !pending.size) return
    const rows = new Map([...pending.values()].map(d => [rowId(d.index), row(d)]))
    apply(steps => steps.map(s => s.kind === 'activity' ? rows.get(s.id) ?? s : s))
  }
  return {
    record(progress: Progress) {
      const index = progress.index ?? 0
      const prev = pending.get(index)
      const same = prev?.name === progress.name && (!prev.id || !progress.id || prev.id === progress.id)
      if (progress.cancelled) {
        if (same) {
          pending.delete(index)
          apply(steps => steps.filter(s => s.kind !== 'activity' || s.id !== rowId(index)))
        }
        return false
      }
      const prior = same ? prev : undefined
      const draft = {
        ...progress, index, startedAt: prior?.startedAt ?? Date.now(), id: progress.id ?? prior?.id,
        file: progress.file ?? prior?.file, lines: progress.lines ?? prior?.lines,
        query: progress.query ?? prior?.query, command: progress.command ?? prior?.command,
      }
      pending.set(index, draft)
      if (!prev) apply(steps => [...steps, row(draft)])
      else if (!same || draft.file !== prev.file || draft.query !== prev.query || draft.command !== prev.command) refresh()
      else throttle.schedule(refresh)
      return !prev
    },
    take(tool: ToolActivity, activityId: string, turnStart = 0) {
      if (!pending.size) return
      const candidates = [...pending.values()].filter(d => d.name === tool.name && (!d.id || d.id === tool.id))
      // Older streams omit IDs. Prefer a matching public argument over arrival
      // order when simultaneous calls of the same tool start in reverse order.
      const args = tool.args
      const draft = candidates.find(d => d.id && d.id === tool.id)
        ?? candidates.find(d => (d.file && [args?.path, args?.file_path, args?.name].includes(d.file))
          || (d.query && d.query === args?.query) || (d.command && d.command === args?.command))
        ?? candidates[0]
      if (!draft) return
      pending.delete(draft.index)
      // A proxy or a suspended tab can deliver several seconds of work in
      // one read. Use the longer observed interval, never add the two clocks.
      if (tool.preparationMs) {
        const observedStart = Math.max(turnStart, Date.now() - tool.preparationMs)
        draft.startedAt = Math.min(draft.startedAt, observedStart)
      }
      const step = row(draft)
      apply(steps => steps.map(s => s.kind === 'activity' && s.id === step.id ? { ...step, id: activityId } : s))
      return step
    },
    clear() {
      throttle.stop()
      if (!pending.size) return
      pending.clear()
      apply(steps => steps.filter(s => s.kind !== 'activity' || !s.id.startsWith('draft-')))
    },
  }
}
