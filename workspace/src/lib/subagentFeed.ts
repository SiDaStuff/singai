import { type ActivityStatus, type TurnSegment } from './activity'
import { toolPresentation } from './toolPresentation'

export interface SubagentToolCallEvent {
  id: string
  name: string
  status: string
  arguments?: string
  result?: string
}

export interface SubagentFeedEvent {
  type: 'thinking' | 'delta' | 'tool'
  text?: string
  tool?: SubagentToolCallEvent
  /** Arrival time, not a fabricated duration derived during rendering. */
  at?: number
}

interface FeedSource {
  status: string
  feed?: SubagentFeedEvent[]
  thinking?: string
  content?: string
}

function toolArgs(raw?: string): Record<string, unknown> | undefined {
  if (!raw) return undefined
  try {
    const args: unknown = JSON.parse(raw)
    return args && typeof args === 'object' && !Array.isArray(args)
      ? args as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** Adapt the recorded feed to the SAME ordered segments the main feed renders.
 * Start/result events update one tool row in place, preserving intervening text
 * and distinct thinking phases. Missing timestamps stay missing, not "now". */
export function subagentFeedSegments(sub: FeedSource): TurnSegment[] {
  const working = ['running', 'active', 'queued'].includes(sub.status)
  const terminal: ActivityStatus = sub.status === 'completed' ? 'completed'
    : sub.status === 'cancelled' ? 'cancelled' : 'failed'
  const events: SubagentFeedEvent[] = sub.feed?.length ? sub.feed : [
    ...(sub.thinking ? [{ type: 'thinking' as const, text: sub.thinking }] : []),
    ...(sub.content ? [{ type: 'delta' as const, text: sub.content }] : []),
  ]
  const segments: TurnSegment[] = []
  const argsById = new Map<string, string>()
  let thinking: Extract<TurnSegment, { kind: 'thinking' }> | undefined
  let previous: SubagentFeedEvent['type'] | undefined

  for (const [index, event] of events.entries()) {
    if (event.type !== 'thinking' && thinking) {
      thinking.status = 'completed'
      thinking.endedAt = event.at ?? thinking.startedAt
      thinking = undefined
    }
    if (event.type === 'thinking' && event.text) {
      if (!thinking) {
        thinking = { kind: 'thinking', id: `feed-thinking-${index}`, text: '', status: 'active', startedAt: event.at ?? 0 }
        segments.push(thinking)
      }
      thinking.text += event.text
    } else if (event.type === 'delta' && event.text) {
      const last = segments[segments.length - 1]
      if (previous === 'delta' && last?.kind === 'text') last.text += event.text
      else segments.push({ kind: 'text', text: event.text })
    } else if (event.type === 'tool' && event.tool) {
      const tool = event.tool
      if (tool.arguments !== undefined) argsById.set(tool.id, tool.arguments)
      const status: ActivityStatus = tool.status === 'success' || tool.status === 'completed' ? 'completed'
        : ['error', 'failed', 'timed_out'].includes(tool.status) ? 'failed'
        : tool.status === 'cancelled' ? 'cancelled'
        : tool.status === 'queued' ? 'queued' : 'active'
      const existing = segments.find((s): s is Extract<TurnSegment, { kind: 'activity' }> => s.kind === 'activity' && s.id === tool.id)
      const settled = status !== 'active' && status !== 'queued'
      const presentation = toolPresentation(tool.name, toolArgs(argsById.get(tool.id)), tool.result)
      if (existing) {
        existing.label = presentation.label
        existing.detail = presentation.detail ?? existing.detail
        existing.output = presentation.output ?? existing.output
        // A late start event must not resurrect a settled tool.
        if (existing.status === 'active' || existing.status === 'queued') {
          existing.status = status
          if (settled) existing.endedAt = event.at
        }
      } else {
        segments.push({ kind: 'activity', id: tool.id, ...presentation, status, startedAt: event.at, endedAt: settled ? event.at : undefined })
      }
    }
    previous = event.type
  }

  if (!working) {
    const endedAt = events[events.length - 1]?.at
    for (const segment of segments) {
      if (segment.kind === 'text' || !['active', 'queued'].includes(segment.status)) continue
      // A successful assignment does not prove a tool without a result succeeded.
      segment.status = segment.kind === 'activity' && terminal === 'completed' ? 'cancelled' : terminal
      segment.endedAt = endedAt ?? segment.startedAt
    }
  }
  return segments
}
