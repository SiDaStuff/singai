import { describe, expect, it } from 'vitest'
import { subagentFeedSegments } from '../subagentFeed'
import type { SubagentFeedEvent } from '../subagentFeed'

const interleaved: SubagentFeedEvent[] = [
  { type: 'delta', text: 'First part.', at: 1000 },
  { type: 'thinking', text: 'Check the file.', at: 2000 },
  { type: 'tool', tool: { id: 'read', name: 'read_project_file', status: 'start', arguments: '{"path":"src/main.rs"}' }, at: 3000 },
  { type: 'tool', tool: { id: 'read', name: 'read_project_file', status: 'success', result: 'File contents' }, at: 4000 },
  { type: 'thinking', text: 'Now verify.', at: 5000 },
  { type: 'delta', text: ' Second part.', at: 6000 },
]

describe('subagent feed adapter', () => {
  it('preserves stream order, distinct reasoning phases and start/result identity', () => {
    const segments = subagentFeedSegments({ status: 'completed', feed: interleaved })
    expect(segments.map((s) => s.kind)).toEqual(['text', 'thinking', 'activity', 'thinking', 'text'])
    expect(segments[2]).toMatchObject({ id: 'read', label: 'Reading src/main.rs', output: 'File contents', status: 'completed', startedAt: 3000, endedAt: 4000 })
    expect(segments[1]).toMatchObject({ text: 'Check the file.', status: 'completed', startedAt: 2000, endedAt: 3000 })
    expect(segments[3]).toMatchObject({ text: 'Now verify.', status: 'completed', startedAt: 5000, endedAt: 6000 })
  })

  it('updates tool identity when arguments arrive with the result and never resurrects a settled row', () => {
    const segments = subagentFeedSegments({ status: 'completed', feed: [
      { type: 'tool', tool: { id: 'one', name: 'read_project_file', status: 'start' }, at: 100 },
      { type: 'tool', tool: { id: 'one', name: 'read_project_file', status: 'success', arguments: '{"path":"src/api.rs"}', result: 'ok' }, at: 200 },
      { type: 'tool', tool: { id: 'one', name: 'read_project_file', status: 'start' }, at: 300 },
    ] })
    expect(segments).toHaveLength(1)
    expect(segments[0]).toMatchObject({ label: 'Reading src/api.rs', status: 'completed', output: 'ok', startedAt: 100, endedAt: 200 })
  })

  it('maps legacy fallback and does not invent timestamps or success', () => {
    expect(subagentFeedSegments({ status: 'running', thinking: 'Old thought.', content: 'Old text' }).map((s) => s.kind)).toEqual(['thinking', 'text'])
    const segments = subagentFeedSegments({ status: 'completed', feed: [{ type: 'tool', tool: { id: 'x', name: 'calculator', status: 'start' } }] })
    expect(segments[0]).toMatchObject({ status: 'cancelled', startedAt: undefined, endedAt: undefined })
  })

  it('keeps tool failures visible while settling a subagent', () => {
    const segments = subagentFeedSegments({ status: 'failed', feed: [
      { type: 'tool', tool: { id: 'x', name: 'read_project_file', status: 'start', arguments: '{broken' } },
      { type: 'tool', tool: { id: 'x', name: 'read_project_file', status: 'error', result: 'Missing path' } },
    ] })
    expect(segments[0]).toMatchObject({ status: 'failed', output: 'Missing path' })
  })
})
