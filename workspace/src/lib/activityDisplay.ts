import { thinkingTopic, type ActivityGroup, type TurnSegment } from './activity'
import { assistantProse } from './chatExperience'

export type Step = Exclude<TurnSegment, { kind: 'text' }>
export type ToolStep = Extract<Step, { kind: 'activity' }>
export const running = (step: Step) => step.status === 'active' || step.status === 'queued'
export const setup = (s: TurnSegment) => s.kind === 'activity' && (s.id === 'context-prep' || /^(?:Preparing|Building) conversation context/i.test(s.label))

/** A private reasoning signal is a live status, never a completed step.
 * Keep public summaries, failures and cancellations in the timeline. */
export const emptyThinking = (s: TurnSegment) => s.kind === 'thinking' && (running(s) ? !thinkingTopic(assistantProse(s.text.slice(-2048))) : !s.text.trim())
export const showSegment = (s: TurnSegment) => s.kind === 'text' || s.status !== 'completed' || !emptyThinking(s)

/** Older traces may lack the overall elapsed time. Include hidden pauses but
 * never add overlapping tool durations or count time since a saved chat. */
export function recordedDuration(segments: TurnSegment[]) {
  let start = Infinity
  let end = 0
  for (const step of segments) {
    if (step.kind === 'text' || !step.startedAt) continue
    start = Math.min(start, step.startedAt)
    if (step.endedAt) end = Math.max(end, step.endedAt)
  }
  return end > start ? end - start : undefined
}

/** Rehydrate only public summaries. Older aggregate thinking fields have no
 * reliable provenance or phase boundary and must never be auto-expanded. */
export function savedSegments(groups: ActivityGroup[], commentary?: Array<{ before: string; text: string }>): TurnSegment[] {
  const before = new Map(commentary?.map(c => [c.before, c.text]))
  const segments: TurnSegment[] = []
  for (const group of groups) for (const a of group.entries) {
    if (['request', 'saving', 'capability', 'answer'].includes(a.kind)) continue
    const text = before.get(a.id)
    if (text) segments.push({ kind: 'text', text })
    if (a.kind === 'thinking') segments.push({ ...a, kind: 'thinking', startedAt: a.startedAt ?? 0, text: a.text ?? '' })
    else segments.push({ ...a, kind: 'activity' })
  }
  return segments
}

/** Keep narration with the activity it introduces. The canonical answer is
 * stored separately and is never duplicated in the activity history. */
export function precedingCommentary(segments: TurnSegment[], answer: string) {
  const result: Array<{ before: string; text: string }> = []
  let text = ''
  let remaining = 20_000
  for (const step of segments) {
    if (remaining <= 0 || result.length >= 200) break
    if (step.kind === 'text') {
      if (step.text !== answer) text += step.text.slice(0, remaining - text.length)
    } else if (text && !setup(step) && showSegment(step)) {
      result.push({ before: step.id, text })
      remaining -= text.length
      text = ''
    }
  }
  return result.length ? result : undefined
}

export function activityFamily(label: string) {
  if (/^(?:(?:Creating|Reading|Revising) task plan|(?:Updating|Updated|Completing|Completed) (?:\d+ )?tasks?\b|Starting task execution|Cancelling plan|Task already up to date)/i.test(label)) return 'tasks'
  if (/^(?:Searching the web|Web search|Browsing the web)/i.test(label)) return 'web'
  if (/^(?:Editing|Creating|Deleting|Writing) (?!task |directory|image|agent|subagent|terminal)/i.test(label)) return 'edit'
  if (/^(?:Reading (?!terminal)|Listing |Searching (?:files|project)|Finding |Exploring project)/i.test(label)) return 'inspect'
  if (/^(?:Running:|Running command)/i.test(label)) return 'command'
  return label
}

const count = (n: number, word: string, plural = word + 's') => `${n} ${n === 1 ? word : plural}`
export function describeSteps(steps: ToolStep[]) {
  const family = activityFamily(steps[0].label)
  const n = steps.length
  if (family === 'tasks') return `Tracked ${count(n, 'task step')}`
  if (family === 'web') return `Ran ${count(n, 'web search', 'web searches')}`
  if (family === 'command') return `Ran ${count(n, 'command')}`
  if (family === 'edit') {
    const files = new Set(steps.map(s => s.label.replace(/^\w+ /, '')))
    return [...files].some(file => /^(?:file|document|artifact)s?$/i.test(file))
      ? `Made ${count(n, 'file change')}` : `Updated ${count(files.size, 'file')}`
  }
  if (family === 'inspect') {
    const searched = steps.filter(s => /^(Finding|Searching)/i.test(s.label)).length
    const listed = steps.filter(s => /^Listing /i.test(s.label)).length
    const reads = n - searched - listed
    const parts = [searched && `ran ${count(searched, 'file search', 'file searches')}`,
      listed && `listed ${count(listed, 'directory', 'directories')}`,
      reads && `read ${count(reads, 'item')}`].filter(Boolean).join(', ')
    return parts.charAt(0).toUpperCase() + parts.slice(1)
  }
  return `${steps[0].label} × ${n}`
}

export type DisplayBlock = Extract<TurnSegment, { kind: 'text' }> | { kind: 'steps'; id: string; steps: Step[]; fold: boolean }

/** Stable first-step keys keep open outputs mounted as adjacent calls arrive.
 * A change of phase closes short runs. Long runs compact even before a reply. */
export function groupSteps(segments: TurnSegment[], streaming: boolean): DisplayBlock[] {
  const result: DisplayBlock[] = []
  let family: string | undefined
  for (const step of segments) {
    const previous = result.at(-1)
    if (step.kind === 'text') {
      if (previous?.kind === 'text') previous.text += step.text
      else result.push({ ...step })
      family = undefined
      continue
    }
    const next = step.kind === 'activity' && step.status === 'completed' && !step.subagentCallId && !setup(step) && !/^(?:review|progress)-/.test(step.id) ? activityFamily(step.label) : undefined
    if (next && next === family && previous?.kind === 'steps') previous.steps.push(step)
    else result.push({ kind: 'steps', id: step.id, steps: [step], fold: false })
    family = next
  }
  for (const [index, block] of result.entries()) {
    if (block.kind !== 'steps' || block.steps.length < 2) continue
    const next = result[index + 1]
    const first = block.steps[0] as ToolStep
    const following = next?.kind === 'steps' ? next.steps[0] : undefined
    const sameRun = following?.kind === 'activity' && running(following) && activityFamily(first.label) === activityFamily(following.label)
    block.fold = !streaming || block.steps.length >= 4 || (!!next && !sameRun)
  }
  return result
}

/** Arguments are used only by the existing tool presenter, never executed. */
export function subToolArguments(raw?: string): Record<string, unknown> {
  if (!raw || raw.length > 64_000) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch { return {} }
}

export function fmtElapsed(startedAt?: number, endedAt?: number): string {
  // Older saved feeds have no clock; zero is their explicit unknown-time sentinel.
  if (startedAt === undefined || startedAt === 0) return ''
  const ms = (endedAt ?? Date.now()) - startedAt
  // If a provider buffered a call, the client may only have observed the
  // final write. Don't present that fraction of a second as the whole job.
  if (ms < 0 || (endedAt != null && ms < 1000)) return ''
  if (ms < 1000) return '<1s'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rest = s % 60
  return rest === 0 ? `${m}m` : `${m}m ${rest}s`
}
