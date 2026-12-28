// Unified live activity trace for a single assistant turn.
//
// The timeline is built from EXISTING SSE events (thinking / tool / subagent /
// ask_user / delta / done) plus a small set of frontend-inferred lifecycle points
// that have no backend event (context prep, request send, save/complete). It does
// NOT replace the underlying tool/subagent/TaskPanel systems — it only *renders*
// a coherent, human-readable, time-stamped view of them.
//
// An activity can be:
//   * queued  — discovered but not yet started,
//   * active  — currently running,
//   * completed / failed / cancelled — terminal.
//
// Status transitions are driven by the real events; the reducer never fabricates
// progression. Elapsed times are real measurements only.

export type ActivityStatus = 'queued' | 'active' | 'completed' | 'failed' | 'cancelled'

/** The stage a turn is in. Ordering is display order, not a strict sequence. */
export type ActivityKind =
  | 'context'
  | 'request'
  | 'thinking'
  | 'capability'
  | 'tool'
  | 'local'
  | 'subagent'
  | 'review'
  | 'progress'
  | 'answer'
  | 'saving'

export interface Activity {
  /** Stable per-turn id (e.g. tool call id, or a stage slug + index). */
  id: string
  kind: ActivityKind
  /** Human-readable label, e.g. "Web search", "Delegating to Researcher". */
  label: string
  /** Optional detail (e.g. a subagent role / a tool's result preview). */
  detail?: string
  output?: string
  modelLabel?: string
  changeId?: string
  /** Subagent call id, when this line can open the detailed stream. */
  subagentCallId?: string
  status: ActivityStatus
  /** Timestamp (epoch ms) the activity started, if known. */
  startedAt?: number
  /** Timestamp (epoch ms) the activity reached a terminal status, if known. */
  endedAt?: number
  /**
   * Streamed reasoning text for a `thinking` activity. Rendered only when the
   * user expands the line; never used for any other kind.
   */
  text?: string
}

/** A completed/failed subagent or tool result kept visible even when siblings fail. */
export interface ActivityGroup {
  /** Human-readable group heading, e.g. "Web search", "Thinking". */
  label: string
  /** True once the group's work is finished (ready to collapse). */
  done: boolean
  entries: Activity[]
}

export interface ActivityTrace {
  /** Ordered timeline of activities, index 0 = oldest. */
  items: Activity[]
  /** Unique labels for grouping during display. */
  groups: ActivityGroup[]
}

/** Create an empty trace. */
export function emptyTrace(): ActivityTrace {
  return { items: [], groups: [] }
}

/** True if any entry is still running (streaming is in progress). */
export function hasActiveActivity(t: ActivityTrace): boolean {
  return t.items.some((a) => a.status === 'active' || a.status === 'queued')
}

/** Mark EVERY active/queued entry terminal with the given status (cleanup). */
export function settleAll(t: ActivityTrace, status: ActivityStatus): ActivityTrace {
  const now = Date.now()
  return {
    items: t.items.map((a) =>
      a.status === 'active' || a.status === 'queued' ? { ...a, status: a.kind === 'subagent' && status === 'completed' ? 'cancelled' : status, endedAt: a.endedAt ?? now } : a,
    ),
    groups: t.groups,
  }
}

/** Set one activity by id to a terminal status (no-op if not present). */
export function settleItem(t: ActivityTrace, id: string, status: ActivityStatus): ActivityTrace {
  const hasId = t.items.some((a) => a.id === id)
  if (!hasId) return t
  const now = Date.now()
  return {
    items: t.items.map((a) => (a.id === id ? { ...a, status, endedAt: a.endedAt ?? now } : a)),
    groups: t.groups,
  }
}

/** Append (or update by id) a single activity. */
export function upsertActivity(
  t: ActivityTrace,
  a: Partial<Activity> & { id: string; kind: ActivityKind; label: string },
): ActivityTrace {
  const exists = t.items.some((x) => x.id === a.id)
  if (exists) {
    return {
      items: t.items.map((x) =>
        x.id === a.id
          ? {
              ...x,
              ...a,
              output: a.output ?? x.output,
              detail: a.detail ?? x.detail,
              subagentCallId: a.subagentCallId ?? x.subagentCallId,
              status: x.kind === 'subagent' && x.status !== 'active' && x.status !== 'queued' ? x.status : a.status ?? x.status,
              startedAt: x.startedAt ?? a.startedAt,
              // Never clear a recorded end time by omission.
              endedAt: a.endedAt ?? x.endedAt ?? (a.status && !['active', 'queued'].includes(a.status) ? Date.now() : undefined),
            }
          : x,
      ),
      groups: t.groups,
    }
  }
  const item: Activity = {
    id: a.id,
    kind: a.kind,
    label: a.label,
    detail: a.detail,
    output: a.output,
    modelLabel: a.modelLabel,
    changeId: a.changeId,
    subagentCallId: a.subagentCallId,
    status: a.status ?? 'active',
    startedAt: a.startedAt,
    endedAt: a.endedAt ?? (a.startedAt && a.status && !['active', 'queued'].includes(a.status) ? Date.now() : undefined),
    text: a.text,
  }
  return { items: [...t.items, item], groups: t.groups }
}

/** Rebuild display groups from the current item list (computed, not stored). */
export function groupTrace(t: ActivityTrace): ActivityGroup[] {
  // Stage headings for each kind, with a generic fallback. These are only used
  // for grouping; the timeline renders the individual entries.
  const HEADING: Record<ActivityKind, string> = {
    context: 'Preparing context',
    request: 'Sending request',
    thinking: 'Thinking',
    capability: 'Activating capabilities',
    tool: 'Executing tools',
    local: 'Using browser tools',
    subagent: 'Coordinating agents',
    review: 'Reviewing results',
    progress: 'Working',
    answer: 'Generating answer',
    saving: 'Saving response',
  }
  const order: ActivityKind[] = [
    'context', 'request', 'thinking', 'capability', 'tool', 'local',
    'subagent', 'review', 'progress', 'answer', 'saving',
  ]
  // Group in display order, inlining detail lines under a stage heading.
  const groups: ActivityGroup[] = []
  for (const kind of order) {
    const entries = t.items.filter((a) => a.kind === kind)
    if (entries.length === 0) continue
    const allDone = entries.every((a) =>
      a.status === 'completed' || a.status === 'failed' || a.status === 'cancelled',
    )
    groups.push({ label: HEADING[kind], done: allDone, entries })
  }
  return groups
}

/**
 * Humanize a tool id into the plain-language line the user reads, e.g.
 * `web_search` → "Web search", `edit_document` → "Editing document".
 * Kept here (not in the page) so the narrative wording is testable.
 */
export function humanizeTool(id: string): string {
  const known: Record<string, string> = {
    web_search: 'Web search',
    skill: 'Using a skill',
    calculator: 'Calculator',
    date_time: 'Date & time',
    unit_converter: 'Unit converter',
    weather: 'Weather',
    personal_memory: 'Personal memory',
    conversation_search: 'Conversation search',
    historical_message_retrieval: 'History',
    create_task_plan: 'Creating task plan',
    get_task_plan: 'Reading task plan',
    update_task: 'Updating task',
    complete_task: 'Completing task',
    revise_task_plan: 'Revising task plan',
    cancel_task_plan: 'Cancelling plan',
    begin_task_execution: 'Starting task execution',
    delegate_to_agent: 'Assigning agent task',
    generate_image: 'Generating image',
    image_edit: 'Editing image',
    generate_image_variation: 'Image variation',
    inspect_image: 'Inspecting image',
    file_analysis: 'Reading file',
    python_sandbox: 'Running code',
    run_python: 'Running Python',
    ask_user: 'Asking you',
    discover_mcp: 'Discovering MCP servers',
    mcp_request: 'Calling an MCP server',
    review_command_safety: 'Reviewing command safety',
    create_document: 'Creating document',
    read_document: 'Reading document',
    edit_document: 'Editing document',
    create_artifact: 'Creating artifact',
    read_artifact: 'Reading artifact',
    edit_artifact: 'Editing artifact',
    list_artifact_sections: 'Indexing artifact sections',
    view_artifact_section: 'Reading artifact section',
    edit_artifact_section: 'Editing artifact section',
    researcher: 'Researcher',
    coder: 'Coder',
    analyst: 'Analyst',
    reviewer: 'Reviewer',
  }
  if (Object.hasOwn(known, id)) return known[id]
  // snake_case → Title Case
  return id
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
}

/**
 * Build the narrative label for a tool call, including its most useful argument
 * so the line reads like a sentence rather than a bare tool name:
 *   * `web_search` + `{query}` → "Searching the web for "rust async""
 *   * `read_document` + `{name}` → "Reading index.html"
 *   * `edit_document` + `{name}` → "Editing index.html"
 *   * `file_analysis` + `{name}` → "Reading report.pdf"
 * Falls back to the humanized tool name when no useful argument is present.
 */
export function toolNarrative(id: string, args?: Record<string, unknown>): string {
  const a = args ?? {}
  const str = (k: string): string | undefined => {
    const v = a[k]
    return typeof v === 'string' && v.trim() ? v.trim() : undefined
  }
  switch (id) {
    case 'skill': {
      const name = str('name')
      return name && /^[a-z][a-z0-9_-]{0,63}$/i.test(name)
        ? `Using ${name.replace(/[_-]+/g, ' ')} skill` : humanizeTool(id)
    }
    case 'read_project_file':
    case 'read_project_file_page': return str('path') ? `Reading ${str('path')}` : 'Reading file'
    case 'read_multiple_files': {
      const paths = Array.isArray(a.paths) ? a.paths.filter((p): p is string => typeof p === 'string') : []
      return paths.length ? `Reading ${paths.join(', ')}` : 'Reading files'
    }
    case 'list_project_files': return `Listing ${str('dir') ?? 'project root'}`
    case 'search_project_files': return str('pattern') ? `Searching files for "${truncate(str('pattern')!, 70)}"` : 'Searching project files'
    case 'project_find': return str('query') ? `Finding "${truncate(str('query')!, 70)}"${str('in_dir') ? ` in ${str('in_dir')}` : ''}` : 'Finding in project'
    case 'get_project_structure': return 'Exploring project structure'
    case 'get_project_info': return 'Inspecting project dependencies and entry points'
    case 'make_dir': return str('path') ? `Creating directory ${str('path')}` : 'Creating directory'
    case 'edit_file': return str('path') ? `Editing ${str('path')}` : 'Editing file'
    case 'create_file': return str('path') ? `Creating ${str('path')}` : 'Creating file'
    case 'delete_file': return str('path') ? `Deleting ${str('path')}` : 'Deleting file'
    case 'run_command': return str('command') ? `Running: ${truncate(str('command')!, 100)}` : 'Running command'
    case 'start_terminal': return str('command') ? 'Opening terminal: ' + truncate(str('command')!, 80) : 'Opening terminal'
    case 'ssh_connect': return str('host') ? 'Connecting to ' + (str('username') ?? 'user') + '@' + str('host') + ' over SSH' : 'Connecting over SSH'
    case 'read_command': return 'Reading terminal output'
    case 'write_command_input': return 'Sending a terminal command'
    case 'write_terminal_text': return 'Typing text in terminal'
    case 'press_terminal_key': return str('key') ? 'Pressing ' + str('key') + ' in terminal' : 'Pressing a terminal key'
    case 'stop_command': return 'Stopping terminal session'
    case 'web_search': {
      const q = str('query')
      return q ? `Searching the web for "${truncate(q, 60)}"` : 'Searching the web'
    }
    case 'read_document': {
      const n = str('name')
      return n ? `Reading ${n}` : 'Reading document'
    }
    case 'edit_document': {
      const n = str('name')
      return n ? `Editing ${n}` : 'Editing document'
    }
    case 'create_document': {
      const n = str('name')
      return n ? `Creating ${n}` : 'Creating document'
    }
    case 'create_artifact': {
      const n = str('name')
      return n ? `Creating ${n}` : 'Creating artifact'
    }
    case 'edit_artifact': {
      const n = str('name')
      return n ? `Editing ${n}` : 'Editing artifact'
    }
    case 'read_artifact': {
      const n = str('name')
      return n ? `Reading ${n}` : 'Reading artifact'
    }
    case 'list_artifact_sections': {
      const n = str('name')
      return n ? `Indexing sections of ${n}` : 'Indexing artifact sections'
    }
    case 'view_artifact_section': {
      const n = str('name')
      const sec = str('section')
      if (n && sec) return `Reading "${sec}" in ${n}`
      if (n) return `Reading a section of ${n}`
      return 'Reading artifact section'
    }
    case 'edit_artifact_section': {
      const n = str('name')
      const sec = str('section')
      if (n && sec) return `Editing "${sec}" in ${n}`
      if (n) return `Editing a section of ${n}`
      return 'Editing artifact section'
    }
    case 'file_analysis': {
      const n = str('name') ?? str('filename')
      return n ? `Reading ${n}` : 'Reading file'
    }
    case 'run_python':
      return 'Running Python'
    case 'python_sandbox':
      return 'Running code'
    case 'delegate_to_agent': {
      const task = str('task')
      return task ? `Assigning agent: ${truncate(task, 100)}` : 'Assigning agent task'
    }
    default:
      return humanizeTool(id)
  }
}

/**
 * One ordered piece of an assistant turn, rendered inline in the conversation.
 *
 * This is what makes the turn read like a transcript instead of a boxed summary:
 * the answer text, each reasoning phase, and each tool call appear in the exact
 * order they happened, interleaved with each other.
 *
 *   text      ??? answer text (markdown)
 *   thinking  ??? one reasoning phase (expandable, timed)
 *   activity  ??? a tool / subagent / review step
 */
export type TurnSegment =
  | { kind: 'text'; text: string }
  | {
      kind: 'thinking'
      id: string
      text: string
      status: ActivityStatus
      startedAt: number
      endedAt?: number
    }
  | {
      kind: 'activity'
      id: string
      label: string
      detail?: string
      output?: string
      modelLabel?: string
      changeId?: string
      status: ActivityStatus
      startedAt?: number
      endedAt?: number
      subagentCallId?: string
    }

/** Append streamed answer text to the trailing text segment (or start one). */
export function appendText(segs: TurnSegment[], text: string): TurnSegment[] {
  if (!text) return segs
  const last = segs[segs.length - 1]
  if (last && last.kind === 'text') {
    return [...segs.slice(0, -1), { kind: 'text', text: last.text + text }]
  }
  return [...segs, { kind: 'text', text }]
}

/** Append streamed reasoning to a phase, creating the phase on first token. */
export function appendThinking(
  segs: TurnSegment[],
  id: string,
  text: string,
  startedAt: number,
): TurnSegment[] {
  const idx = segs.findIndex((s) => s.kind === 'thinking' && s.id === id)
  if (idx === -1) {
    return [...segs, { kind: 'thinking', id, text, status: 'active', startedAt }]
  }
  const cur = segs[idx] as Extract<TurnSegment, { kind: 'thinking' }>
  const next = [...segs]
  next[idx] = { ...cur, text: cur.text + text }
  return next
}

/** Settle a reasoning phase (freezes its duration). */
export function settleThinking(
  segs: TurnSegment[],
  id: string,
  status: ActivityStatus,
): TurnSegment[] {
  const now = Date.now()
  return segs.map((s) =>
    s.kind === 'thinking' && s.id === id && s.status === 'active'
      ? { ...s, status, endedAt: s.endedAt ?? now }
      : s,
  )
}

/** Append (or update by id) a tool/subagent/review step in place. */
export function pushActivitySegment(
  segs: TurnSegment[],
  a: {
    id: string
    label: string
    detail?: string
    output?: string
    modelLabel?: string
    changeId?: string
    status: ActivityStatus
    startedAt?: number
    subagentCallId?: string
  },
): TurnSegment[] {
  const idx = segs.findIndex((s) => s.kind === 'activity' && s.id === a.id)
  if (idx === -1) {
    return [
      ...segs,
      {
        kind: 'activity',
        id: a.id,
        label: a.label,
        detail: a.detail,
        output: a.output,
        modelLabel: a.modelLabel,
        changeId: a.changeId,
        status: a.status,
        startedAt: a.startedAt ?? Date.now(),
        subagentCallId: a.subagentCallId,
      },
    ]
  }
  const cur = segs[idx] as Extract<TurnSegment, { kind: 'activity' }>
  const next = [...segs]
  next[idx] = {
    ...cur,
    label: a.label,
    detail: a.detail ?? cur.detail,
    output: a.output ?? cur.output,
    modelLabel: a.modelLabel ?? cur.modelLabel,
    changeId: a.changeId ?? cur.changeId,
    status: cur.subagentCallId && cur.status !== 'active' && cur.status !== 'queued' ? cur.status : a.status,
    endedAt: a.status === 'active' || a.status === 'queued' ? cur.endedAt : cur.endedAt ?? Date.now(),
    startedAt: cur.startedAt ?? a.startedAt,
    subagentCallId: a.subagentCallId ?? cur.subagentCallId,
  }
  return next
}

/** Settle one activity segment. */
export function settleActivitySegment(
  segs: TurnSegment[],
  id: string,
  status: ActivityStatus,
): TurnSegment[] {
  const now = Date.now()
  return segs.map((s) =>
    s.kind === 'activity' && s.id === id && (s.status === 'active' || s.status === 'queued')
      ? { ...s, status, endedAt: s.endedAt ?? now }
      : s,
  )
}

/** Settle every still-running segment (turn end). */
export function settleAllSegments(segs: TurnSegment[], status: ActivityStatus): TurnSegment[] {
  const now = Date.now()
  return segs.map((s) => {
    if (s.kind === 'text') return s
    if (s.status !== 'active' && s.status !== 'queued') return s
    return { ...s, status: s.kind === 'activity' && s.subagentCallId && status === 'completed' ? 'cancelled' : status, endedAt: s.endedAt ?? now }
  })
}

/**
 * Drop the answer text the backend just superseded (a nudged pass is being
 * restated). Only the TRAILING text is dropped: earlier narration that preceded a
 * tool call is real history the user watched happen, and reasoning/tool steps
 * always stay.
 */
export function resetTextSegments(segs: TurnSegment[]): TurnSegment[] {
  let end = segs.length
  while (end > 0 && segs[end - 1].kind === 'text') end -= 1
  return segs.slice(0, end)
}

/**
 * Reconcile the transcript's text with the turn's FINAL answer.
 *
 * The backend's contract is "the answer is the last pass that wrote text", so the
 * persisted content can differ from what streamed live. Two things must happen:
 *   * a text segment the final answer merely RESTATES is dropped (this is the
 *     duplicate-answer bug: the model restated its plan and it printed twice);
 *   * the final answer is present exactly once, last.
 * Distinct narration (text the final answer does not contain) is kept, because it
 * is real progress the user watched happen.
 */
export function reconcileTextSegments(segs: TurnSegment[], finalText: string): TurnSegment[] {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
  const target = norm(finalText)
  if (!target) return segs
  const kept = segs.filter((s) => s.kind !== 'text' || !target.includes(norm(s.text)))
  return [...kept, { kind: 'text', text: finalText }]
}

/** The answer text carried by the segments (used to keep `content` in sync). */
export function segmentsText(segs: TurnSegment[]): string {
  return segs
    .filter((s): s is Extract<TurnSegment, { kind: 'text' }> => s.kind === 'text')
    .map((s) => s.text)
    .join('')
}

/** Rank recent public summary lines. Prefer short, action-led checkpoints over
 * explanations, but let older topics age out as the summary moves forward. */
export function selectThinkingTopic(text?: string) {
  if (!text) return undefined
  // Retain separator lengths so each line has a stable stream offset.
  const parts = text.slice(-2048)
    .replace(/```[\s\S]*?(?:```|$)/g, block => ' '.repeat(block.length))
    .split(/([\r\n]+|(?<=[.!?;])\s+|(?<=[。！？；]))/u)
  let offset = text.length
  let best: { line: string; checkpoint: number } | undefined
  let high = -Infinity
  let age = 0
  for (let i = parts.length - 1; i >= 0 && age < 5; i--) {
    offset -= parts[i].length
    const raw = parts[i].trim()
    if (!raw) continue
    const heading = /^(?:#{1,6}\s|\*\*[^*]+\*\*$)/.test(raw)
    let line = raw.replace(/^(?:#{1,6}|>|[-+•]|\d+[.)])\s+/, '')
      .replace(/\[([^\]\n]+)\]\([^\n)]*\)/g, '$1')
      .replace(/[*`]+|(?<!\w)_+|_+(?!\w)/g, '')
      .replace(/^(?:thinking|progress|status)\s*[:·–—-]\s*/i, '')
      .replace(/\s+/g, ' ').replace(/[.,;:。]+$/, '').trim()
    // Suppress incomplete headings, prompt recaps, code and generic labels.
    if (!/\p{L}/u.test(line) || /^(?:request|user(?:'s)? (?:request|prompt)|prompt|last step)\s*[:·–—-]/i.test(line)
      || /^(?:the user (?:wants|asked|needs)|i (?:want|would like)|you (?:asked|want))\b/i.test(line)
      || /^(?:thinking|working|plan|analysis|summary|reasoning|next|current request|let me)[.…]*$/i.test(line)
      || /\[\[(?:sing|focus):|https?:\/\/|[{}]|^\s*(?:const|let|var|import|function)\s/.test(line)) continue
    const compactScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(line)
    if (compactScript ? line.length < 2 : line.length < 5 || (!line.includes(' ') && !heading)) continue
    if (!compactScript && /^\S+\s+(?:a|an|the|for|with|to|and|of|in|on|\p{L})$/iu.test(line)) continue
    const action = /^\p{L}{2,}ing\s/iu.test(line)
    const score = (action ? 4 : 0) + (heading ? 1 : 0) + (line.length <= 72 ? 2 : 0) - age * 2
    age++
    if (score <= high) continue
    high = score
    // Keep the line identity stable as more tokens arrive. An identical
    // opening verb in a new sentence still marks a new checkpoint.
    const checkpoint = i === 0 ? 0 : offset
    if (line.length > 80) {
      const words = Array.from(line).slice(-72).join('')
      const space = words.indexOf(' ')
      line = '…' + (space >= 0 && space < 22 ? words.slice(space + 1) : words)
    }
    best = { line, checkpoint }
  }
  return best
}

export function thinkingTopic(text?: string): string | undefined {
  return selectThinkingTopic(text)?.line
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`
}

/**
 * Collapse duplicate web-search/subagent activities that share a label + detail.
 * Retries can be separated by thinking/subagent lifecycle events, so limiting
 * this to adjacent rows still leaves duplicate quota errors in the timeline.
 * Other tools retain their normal failure history.
 *
 * Identical SUCCESSFUL web searches are collapsed too: a model that proposes the
 * same query twice (the reported "searches the web twice" bug) must not render
 * two identical "Searching the web for …" rows.
 */
export function collapseDuplicateFailures(t: ActivityTrace): ActivityTrace {
  const items: Activity[] = []
  const seenWebSearchFailures = new Set<string>()
  const seenWebSearchSuccesses = new Set<string>()
  // A web-search row is labelled either "Web search" (humanized) or
  // "Searching the web for …" (narrative), depending on whether args were known.
  const isWebSearch = (a: Activity) =>
    a.kind === 'tool' && (a.label === 'Web search' || a.label.startsWith('Searching the web'))
  for (const a of t.items) {
    if (isWebSearch(a)) {
      const key = `${a.label}\u0000${(a.detail ?? '').trim().toLowerCase()}`
      if (a.status === 'failed') {
        if (seenWebSearchFailures.has(key)) continue
        seenWebSearchFailures.add(key)
      } else if (a.status === 'completed') {
        if (seenWebSearchSuccesses.has(key)) continue
        seenWebSearchSuccesses.add(key)
      }
    } else if (a.status === 'failed' && a.kind === 'subagent') {
      const key = `${a.kind}\u0000${a.label}\u0000${(a.detail ?? '').trim().toLowerCase()}`
      if (seenWebSearchFailures.has(key)) continue
      seenWebSearchFailures.add(key)
    }
    items.push(a)
  }
  return { items, groups: t.groups }
}
