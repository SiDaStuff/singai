// Pure unit tests for the activity trace reducer (status transitions, grouping,
// and cleanup). Never touches the network, IndexedDB, or .env.
import { describe, it, expect } from 'vitest'
import {
  emptyTrace,
  upsertActivity,
  settleItem,
  settleAll,
  groupTrace,
  hasActiveActivity,
  collapseDuplicateFailures,
  humanizeTool,
  toolNarrative,
  thinkingTopic,
  appendText,
  appendThinking,
  settleThinking,
  pushActivitySegment,
  settleActivitySegment,
  settleAllSegments,
  resetTextSegments,
  reconcileTextSegments,
  segmentsText,
  type TurnSegment,
} from '../activity'

describe('activity trace reducer', () => {
  it('retains worker identity from the first event into persisted segments', () => {
    const assignment = { id: 'agent-1', kind: 'subagent' as const, label: 'Audit storage', subagentCallId: 'call-1', status: 'queued' as const }
    const trace = upsertActivity(emptyTrace(), assignment)
    expect(trace.items[0].subagentCallId).toBe('call-1')
    const segments = pushActivitySegment([], trace.items[0])
    expect(segments[0]).toMatchObject({ subagentCallId: 'call-1', status: 'queued' })
  })
  it('does not invent worker success when the parent turn ends', () => {
    const assignment = { id: 'agent-1', kind: 'subagent' as const, label: 'Audit storage', subagentCallId: 'a', status: 'active' as const }
    const trace = settleAll(upsertActivity(emptyTrace(), assignment), 'completed')
    expect(trace.items[0].status).toBe('cancelled')
    const segments = settleAllSegments(pushActivitySegment([], assignment), 'completed')
    expect(segments[0]).toMatchObject({ status: 'cancelled' })
  })

  it('retains worker failure and output when late updates arrive', () => {
    let trace = upsertActivity(emptyTrace(), { id: 'agent-1', kind: 'subagent', label: 'Audit storage', subagentCallId: 'a', status: 'failed', output: 'Failure evidence' })
    trace = upsertActivity(trace, { id: 'agent-1', kind: 'subagent', label: 'Audit storage', status: 'active', output: undefined })
    expect(trace.items[0]).toMatchObject({ status: 'failed', output: 'Failure evidence', subagentCallId: 'a' })
    let segments = pushActivitySegment([], { id: 'agent-1', label: 'Audit storage', subagentCallId: 'a', status: 'failed', output: 'Failure evidence' })
    segments = pushActivitySegment(segments, { id: 'agent-1', label: 'Audit storage', status: 'active' })
    expect(segments[0]).toMatchObject({ status: 'failed', output: 'Failure evidence' })
  })

  it('appends new activities and updates existing ones by id', () => {
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'req', kind: 'request', label: 'Sending request', status: 'active' })
    t = upsertActivity(t, { id: 'thinking', kind: 'thinking', label: 'Thinking', status: 'active' })
    expect(t.items).toHaveLength(2)
    // Update the request entry in place (no new entry).
    t = upsertActivity(t, { id: 'req', kind: 'request', label: 'Sending request', status: 'completed' })
    expect(t.items).toHaveLength(2)
    expect(t.items.find((a) => a.id === 'req')?.status).toBe('completed')
  })

  it('settles a single item and reports active presence', () => {
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'tool', kind: 'tool', label: 'Web search', status: 'active' })
    expect(hasActiveActivity(t)).toBe(true)
    t = settleItem(t, 'tool', 'completed')
    expect(hasActiveActivity(t)).toBe(false)
  })

  it('keeps the original start time while an activity receives live updates', () => {
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'thinking', kind: 'thinking', label: 'Thinking', status: 'active', startedAt: 100 })
    t = upsertActivity(t, { id: 'thinking', kind: 'thinking', label: 'Thinking', detail: 'Considering the answer', status: 'active' })
    expect(t.items[0].startedAt).toBe(100)
  })

  it('settleAll marks every running/queued entry terminal', () => {
    let t = emptyTrace()
    t = upsertActivity(t, { id: 't', kind: 'tool', label: 'A', status: 'active' })
    t = upsertActivity(t, { id: 'u', kind: 'tool', label: 'B', status: 'queued' })
    t = upsertActivity(t, { id: 'c', kind: 'tool', label: 'C', status: 'completed' })
    t = settleAll(t, 'cancelled')
    expect(t.items.find((a) => a.id === 't')?.status).toBe('cancelled')
    expect(t.items.find((a) => a.id === 'u')?.status).toBe('cancelled')
    // Completed entries are not downgraded.
    expect(t.items.find((a) => a.id === 'c')?.status).toBe('completed')
  })

  it('groups activities by stage in display order, marking a group done when all terminal', () => {
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'ctx', kind: 'context', label: 'Preparing context', status: 'completed' })
    t = upsertActivity(t, { id: 'think', kind: 'thinking', label: 'Thinking', status: 'active' })
    t = upsertActivity(t, { id: 'tool1', kind: 'tool', label: 'Web search', status: 'completed' })
    t = upsertActivity(t, { id: 'tool2', kind: 'tool', label: 'Calculator', status: 'failed' })
    const groups = groupTrace(t)
    expect(groups.map((g) => g.label)).toEqual(['Preparing context', 'Thinking', 'Executing tools'])
    // Context group is done (single completed entry).
    expect(groups[0].done).toBe(true)
    // Thinking group still active.
    expect(groups[1].done).toBe(false)
    // Tools group has 2 entries, at least one failed → considered done (all terminal).
    expect(groups[2].done).toBe(true)
  })

  it('does not invent progress and clears stale spinners on error/cancel', () => {
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'req', kind: 'request', label: 'Sending request', status: 'active' })
    t = upsertActivity(t, { id: 'tool', kind: 'tool', label: 'Web search', status: 'active' })
    // A stop/cancel clears every running item to cancelled, never failed.
    t = settleAll(t, 'cancelled')
    expect(hasActiveActivity(t)).toBe(false)
    expect(t.items.every((a) => a.status === 'cancelled')).toBe(true)
  })

  it('renders ULTRA verification/review as one review stage, not repeated answers', () => {
    // The ULTRA pipeline emits static stage labels while it inspects/improves the
    // answer. They must collapse into a single "Reviewing results" group entry
    // (upsert by id), never accumulate one entry per pass.
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'answer', kind: 'answer', label: 'Generating your answer', status: 'active' })
    t = upsertActivity(t, { id: 'review', kind: 'review', label: 'Verifying the answer', status: 'active' })
    t = upsertActivity(t, { id: 'review', kind: 'review', label: 'Reviewing the answer', status: 'active' })
    t = upsertActivity(t, { id: 'review', kind: 'review', label: 'Reviewing the answer', status: 'active' })

    const review = t.items.filter((a) => a.kind === 'review')
    expect(review).toHaveLength(1)
    expect(review[0].label).toBe('Reviewing the answer')

    const groups = groupTrace(t)
    expect(groups.map((g) => g.label)).toEqual(['Reviewing results', 'Generating answer'])
  })

  it('collapses consecutive identical failed retries into one row (web search quota bug)', () => {
    // A model that retries a doomed web_search produces TWO tool ids with the
    // same label + error detail. The user should see ONE box, not two.
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'tool-1', kind: 'tool', label: 'Web search', status: 'failed', detail: 'Monthly credit limit reached for this account' })
    t = upsertActivity(t, { id: 'tool-2', kind: 'tool', label: 'Web search', status: 'failed', detail: 'Monthly credit limit reached for this account' })
    t = collapseDuplicateFailures(t)
    const failed = t.items.filter((a) => a.status === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0].id).toBe('tool-1')
  })

  it('collapses identical SUCCESSFUL web searches (the "searches twice" bug)', () => {
    // A model that proposes the same query twice must render ONE row, not two.
    let t = emptyTrace()
    t = upsertActivity(t, { id: 's1', kind: 'tool', label: 'Searching the web for "rust"', status: 'completed' })
    t = upsertActivity(t, { id: 's2', kind: 'tool', label: 'Searching the web for "rust"', status: 'completed' })
    t = collapseDuplicateFailures(t)
    expect(t.items.filter((a) => a.label.startsWith('Searching the web'))).toHaveLength(1)
    // Two DIFFERENT queries are both kept.
    let t2 = emptyTrace()
    t2 = upsertActivity(t2, { id: 'a', kind: 'tool', label: 'Searching the web for "rust"', status: 'completed' })
    t2 = upsertActivity(t2, { id: 'b', kind: 'tool', label: 'Searching the web for "go"', status: 'completed' })
    t2 = collapseDuplicateFailures(t2)
    expect(t2.items).toHaveLength(2)
  })

  it('keeps distinct web-search failures but removes non-consecutive duplicates', () => {
    let t = emptyTrace()
    t = upsertActivity(t, { id: 'a', kind: 'tool', label: 'Web search', status: 'failed', detail: 'Monthly credit limit reached for this account' })
    // A different tool in between must not allow a retry to create a duplicate.
    t = upsertActivity(t, { id: 'calc', kind: 'tool', label: 'Calculator', status: 'completed' })
    t = upsertActivity(t, { id: 'b', kind: 'tool', label: 'Web search', status: 'failed', detail: 'Monthly credit limit reached for this account' })
    t = collapseDuplicateFailures(t)
    expect(t.items.filter((a) => a.label === 'Web search')).toHaveLength(1)
    // Different detail → both kept even when consecutive.
    let t2 = emptyTrace()
    t2 = upsertActivity(t2, { id: 'x', kind: 'tool', label: 'Web search', status: 'failed', detail: 'detail one' })
    t2 = upsertActivity(t2, { id: 'y', kind: 'tool', label: 'Web search', status: 'failed', detail: 'detail two' })
    t2 = collapseDuplicateFailures(t2)
    expect(t2.items).toHaveLength(2)
    // Active rows are never collapsed.
    let t3 = emptyTrace()
    t3 = upsertActivity(t3, { id: 'p', kind: 'tool', label: 'Web search', status: 'active', detail: 'Monthly credit limit reached for this account' })
    t3 = upsertActivity(t3, { id: 'q', kind: 'tool', label: 'Web search', status: 'active', detail: 'Monthly credit limit reached for this account' })
    t3 = collapseDuplicateFailures(t3)
    expect(t3.items).toHaveLength(2)
  })
})

describe('activity narrative labels', () => {
  it('names a web search with its query', () => {
    expect(toolNarrative('web_search', { query: 'rust async runtime' })).toBe(
      'Searching the web for "rust async runtime"',
    )
    expect(toolNarrative('web_search', {})).toBe('Searching the web')
  })

  it('names document work with the filename', () => {
    expect(toolNarrative('read_document', { name: 'index.html' })).toBe('Reading index.html')
    expect(toolNarrative('edit_document', { name: 'index.html' })).toBe('Editing index.html')
    expect(toolNarrative('create_document', { name: 'report.md' })).toBe('Creating report.md')
  })

  it('names artifact work (whole file + per-section), the renamed surface', () => {
    expect(toolNarrative('create_artifact', { name: 'site.html' })).toBe('Creating site.html')
    expect(toolNarrative('edit_artifact', { name: 'site.html' })).toBe('Editing site.html')
    expect(toolNarrative('read_artifact', { name: 'site.html' })).toBe('Reading site.html')
    expect(toolNarrative('list_artifact_sections', { name: 'site.html' }))
      .toBe('Indexing sections of site.html')
    expect(toolNarrative('view_artifact_section', { name: 'site.html', section: 'Home' }))
      .toBe('Reading "Home" in site.html')
    expect(toolNarrative('edit_artifact_section', { name: 'site.html', section: 'Pricing' }))
      .toBe('Editing "Pricing" in site.html')
    expect(humanizeTool('view_artifact_section')).toBe('Reading artifact section')
  })

  it('names a subagent delegation', () => {
    expect(toolNarrative('delegate_to_agent', { task: 'Audit storage' })).toBe(
      'Assigning agent: Audit storage',
    )
    expect(toolNarrative('delegate_to_agent', {})).toBe('Assigning agent task')
  })

  it('falls back to a humanized tool name', () => {
    expect(toolNarrative('python_sandbox')).toBe('Running code')
    expect(toolNarrative('run_python')).toBe('Running Python')
    expect(toolNarrative('some_new_tool')).toBe('Some New Tool')
    expect(humanizeTool('web_search')).toBe('Web search')
  })

  it('truncates a very long query', () => {
    const long = 'x'.repeat(200)
    const label = toolNarrative('web_search', { query: long })
    expect(label.length).toBeLessThan(90)
    expect(label.endsWith('"')).toBe(true)
  })
})
describe('turn segments (interleaved transcript)', () => {
  it('interleaves text, reasoning, and tools in the order they happened', () => {
    let s: TurnSegment[] = []
    s = appendText(s, 'Let me check.')
    s = appendThinking(s, 't1', 'I should search.', 1000)
    s = settleThinking(s, 't1', 'completed')
    s = pushActivitySegment(s, { id: 'w1', label: 'Searching the web for "x"', status: 'active' })
    s = settleActivitySegment(s, 'w1', 'completed')
    s = appendThinking(s, 't2', 'Now I can answer.', 2000)
    s = settleThinking(s, 't2', 'completed')
    s = appendText(s, 'The answer.')

    expect(s.map((x) => x.kind)).toEqual([
      'text', 'thinking', 'activity', 'thinking', 'text',
    ])
    // Each reasoning phase keeps its own text (never merged into one row).
    const phases = s.filter((x) => x.kind === 'thinking')
    expect(phases).toHaveLength(2)
    expect(segmentsText(s)).toBe('Let me check.The answer.')
  })

  it('freezes a reasoning phase duration when it settles', () => {
    let s = appendThinking([], 't1', 'hmm', Date.now() - 5000)
    s = settleThinking(s, 't1', 'completed')
    const phase = s[0]
    expect(phase.kind).toBe('thinking')
    if (phase.kind !== 'thinking') throw new Error('expected thinking')
    expect(phase.endedAt).toBeDefined()
    expect(phase.endedAt! - phase.startedAt).toBeGreaterThanOrEqual(4000)
  })

  it('settles every running segment at turn end', () => {
    let s: TurnSegment[] = []
    s = appendThinking(s, 't1', 'x', Date.now())
    s = pushActivitySegment(s, { id: 'w1', label: 'Web search', status: 'active' })
    s = settleAllSegments(s, 'completed')
    expect(s.every((x) => x.kind === 'text' || x.status === 'completed')).toBe(true)
  })

  it('drops superseded answer text but keeps reasoning and tool history', () => {
    let s: TurnSegment[] = []
    s = appendThinking(s, 't1', 'reasoning', 1000)
    s = appendText(s, 'superseded draft')
    s = resetTextSegments(s)
    expect(segmentsText(s)).toBe('')
    expect(s).toHaveLength(1)
    expect(s[0].kind).toBe('thinking')
  })

  it('keeps narration that preceded a tool call when the trailing text is reset', () => {
    // Only the text the backend superseded is dropped. Narration the user already
    // watched happen before a tool call is real history and must survive.
    let s: TurnSegment[] = []
    s = appendText(s, 'Let me look that up.')
    s = pushActivitySegment(s, { id: 'w1', label: 'Web search', status: 'completed' })
    s = appendText(s, 'superseded draft')
    s = resetTextSegments(s)
    expect(segmentsText(s)).toBe('Let me look that up.')
    expect(s.some((x) => x.kind === 'activity')).toBe(true)
  })

  it('reconciles a restated answer so it appears exactly once', () => {
    // The reported bug: the model wrote a plan, ran a tool, then restated the plan.
    const plan = 'Here is the plan: build the site.'
    let s: TurnSegment[] = []
    s = appendText(s, plan)
    s = pushActivitySegment(s, { id: 'w1', label: 'Creating index.html', status: 'completed' })
    s = appendText(s, plan)
    s = reconcileTextSegments(s, plan)
    expect(segmentsText(s)).toBe(plan)
    expect(s.filter((x) => x.kind === 'text')).toHaveLength(1)
    // The tool step survives: it is real history, not a restatement.
    expect(s.some((x) => x.kind === 'activity')).toBe(true)
  })

  it('keeps distinct narration that the final answer does not contain', () => {
    let s: TurnSegment[] = []
    s = appendText(s, 'Let me look that up.')
    s = pushActivitySegment(s, { id: 'w1', label: 'Web search', status: 'completed' })
    s = appendText(s, 'The weather is 47F.')
    s = reconcileTextSegments(s, 'The weather is 47F.')
    expect(segmentsText(s)).toBe('Let me look that up.The weather is 47F.')
  })
})

describe('thinkingTopic', () => {
  it('follows the latest sentence, including when it is in the same paragraph', () => {
    expect(thinkingTopic('Checking the route. Comparing later trains.')).toBe('Comparing later trains')
    expect(thinkingTopic('正在检查路线。比较其他方案。')).toBe('比较其他方案')
  })

  it('strips markdown noise and keeps the previous topic until the new heading has substance', () => {
    expect(thinkingTopic('**Plan**\n- step one')).toBe('step one')
    expect(thinkingTopic('**First step**\n\n**S')).toBe('First step')
    expect(thinkingTopic('**First step**\n\n## Comparing [results](url)')).toBe('Comparing results')
    expect(thinkingTopic('Comparing results\n```js\nlet x = 2')).toBe('Comparing results')
    expect(thinkingTopic('**  \n#')).toBeUndefined()
  })

  it('keeps the most recent words of a long streaming paragraph', () => {
    const topic = thinkingTopic('earlier words '.repeat(1000) + 'checking weather near the station')
    expect(topic).toMatch(/checking weather near the station$/)
    expect(topic!.length).toBeLessThanOrEqual(96)
  })

  it('switches to the latest Responses summary part instead of the first topic', () => {
    expect(thinkingTopic('**Preparing frontend review**\n\n**Capturing command output**')).toBe('Capturing command output')
  })

  it('prefers recent action lines to restatements, filler and partial headings', () => {
    expect(thinkingTopic('Request · I want more fun like a racing game')).toBeUndefined()
    expect(thinkingTopic('I want more fun like a racing game')).toBeUndefined()
    expect(thinkingTopic('**Creating game design doc**\nThe user wants a game.\nIt needs a clear goal.\n**T')).toBe('Creating game design doc')
    expect(thinkingTopic('**Creating game design doc**\nIt needs a clear goal.\nTesting the controls.')).toBe('Testing the controls')
    expect(thinkingTopic('Checking details.\n```js\nconst x = 42')).toBe('Checking details')
  })

  it('returns undefined for empty reasoning', () => {
    expect(thinkingTopic(undefined)).toBeUndefined()
    expect(thinkingTopic('   ')).toBeUndefined()
  })
})
