import { toolNarrative } from './activity'

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
const number = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const string = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined

/** Prefer the diagnostic itself to a traceback header, source excerpt or shell metadata. */
export function commandErrorPreview(output: string): string {
  // A compiler may emit warnings on stderr but the error on stdout. Prefer a
  // specific diagnostic from either stream, then favor stderr over summaries.
  const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/^stderr:$|^\^+$/.test(line))
  const stdoutAt = lines.indexOf('stdout:')
  const preferred = stdoutAt > 0 ? lines.slice(0, stdoutAt) : lines.slice(stdoutAt + 1)
  const diagnostic = lines.find((line) => /^(?:[\w.]+(?:Error|Exception)|error|fatal)(?:\b|:)|\berror (?:TS\d+|[A-Z]\d{3,}):/i.test(line))
    ?? preferred.find((line) => /\b(?:error|failed|not found|denied|cannot|is not recognized)\b/i.test(line))
    ?? preferred[0] ?? 'Command failed without diagnostic output.'
  return diagnostic.length > 160 ? diagnostic.slice(0, 157) + '…' : diagnostic
}

/** One presenter for SSE results and desktop bridge enrichment. Read windows are
 * not edits: show their actual source lines, never invented +0/-0 statistics. */
export function toolPresentation(tool: string, args: Record<string, unknown> = {}, result?: unknown): {
  label: string
  detail?: string
  output?: string
} {
  // Skill documents are model context. Only show the validated skill name.
  if (tool === 'skill') return { label: toolNarrative(tool, args) }
  let parsed = result
  if (typeof result === 'string') {
    try { parsed = JSON.parse(result) } catch { /* Plain-text results are valid. */ }
  }
  const envelope = record(parsed)
  const value = record(envelope?.result) ?? envelope
  if (value?.ok === true && (tool === 'complete_task' || tool === 'update_task')) {
    const tasks = record(value.plan)?.tasks
    const ids = Array.isArray(value.completed) ? value.completed : []
    if (value.changed === false) return { label: 'Task already up to date' }
    if (Array.isArray(tasks)) {
      const rows = tasks.map(record).filter((task): task is Record<string, unknown> => !!task &&
        (ids.length ? ids.includes(task.id) : task.id === args.task_id))
      if (rows.length) {
        const done = rows.every(task => task.status === 'completed')
        const label = done ? (rows.length === 1 ? 'Completed task' : `Completed ${rows.length} tasks`) : 'Updated task'
        const output = rows.map(task => [string(task.title), string(task.result) ?? string(task.status)?.replaceAll('_', ' ')].filter(Boolean).join(' — ')).join('\n')
        return { label, detail: rows.length === 1 ? string(rows[0].title) : undefined, output }
      }
    }
  }
  const path = string(args.path) ?? string(args.file_path) ?? string(value?.file) ?? string(value?.path)
  const names = Array.isArray(value?.entries)
    ? value.entries.map((entry) => string(record(entry)?.file)).filter((name): name is string => Boolean(name))
    : undefined
  const command = tool === 'run_command' ? string(args.command) ?? string(value?.command) : undefined
  const label = toolNarrative(tool, { ...args, ...(command ? { command } : {}), ...(path ? { path } : {}), ...(names?.length && !Array.isArray(args.paths) ? { paths: names } : {}) })
  const lines = Array.isArray(value?.lines) ? value.lines.filter((line): line is string => typeof line === 'string') : undefined
  let detail: string | undefined
  let output: string | undefined

  if (tool === 'read_project_file' || tool === 'read_project_file_page') {
    const start = number(value?.start_line) ?? number(args.start_line) ?? 1
    const end = number(value?.end_line) ?? (lines ? start + lines.length - 1 : number(args.end_line))
    const total = number(value?.total_lines)
    detail = lines?.length === 0 ? `No lines returned${total !== undefined ? ` · ${total} total lines` : ''}`
      : `${end !== undefined ? `Lines ${start}–${end}` : `From line ${start}`}${total !== undefined ? ` of ${total}` : ''}${value?.truncated ? ' (truncated)' : ''}`
    if (lines) output = `${path ?? 'File'}\n${lines.map((line, i) => `${start + i}: ${line}`).join('\n')}`
  } else if (['edit_file', 'create_file', 'delete_file'].includes(tool)) {
    const start = number(value?.start_line)
    const added = number(value?.added)
    const removed = number(value?.removed)
    if (added !== undefined || removed !== undefined) {
      detail = `${start !== undefined ? `Line ${start} · ` : ''}+${added ?? 0} −${removed ?? 0}`
    }
  } else if (tool === 'read_multiple_files') {
    const count = names?.length ?? (Array.isArray(args.paths) ? args.paths.length : undefined)
    if (count !== undefined) detail = `${count} files`
  } else if (tool === 'list_project_files') {
    detail = `Directory: ${string(args.dir) ?? 'project root'}${number(args.depth) !== undefined ? ` · depth ${args.depth}` : ''}`
  } else if (tool === 'project_find' || tool === 'search_project_files') {
    const matches = Array.isArray(value?.matches) ? value.matches.length : undefined
    detail = [string(args.glob), matches !== undefined ? `${matches} matches` : undefined].filter(Boolean).join(' · ') || undefined
  } else if (tool === 'run_command' && value) {
    const code = number(value.exit_code)
    const failed = value.ok === false || envelope?.ok === false || !!value.error || (code != null && code !== 0)
    const stdout = string(value.stdout)?.trim()
    const stderr = string(value.stderr)?.trim()
    const diagnostics = [string(value.error), stderr && 'stderr:\n' + stderr, stdout && 'stdout:\n' + stdout]
      .filter(Boolean).join('\n\n')
    if (value.background === true && !failed) {
      detail = 'Started in background' + (number(value.pid) !== undefined ? ' · PID ' + value.pid : '')
      output = detail
    } else {
      output = diagnostics || (failed ? 'Command failed without diagnostic output.' : 'Command completed successfully.')
      detail = failed ? commandErrorPreview(output) : 'Exit code: ' + (code ?? 'not run')
      if (failed && code != null) output += '\n\nExit code: ' + code
    }
  }
  if (result !== undefined && output === undefined) {
    const error = string(value?.error)
    if (error && tool === 'edit_file') {
      const hint = string(value?.hint) ?? 'Read the file again, then copy a short, unique block exactly as shown, including spaces and line breaks.'
      output = `${error}\n\n${hint}\n\nExample (replace the sample text with the exact text returned by read_project_file):\n{\n  "path": "src/App.tsx",\n  "search": "  const title = \"Sing\";",\n  "replace": "  const title = \"Sing AI\";"\n}\n\nIf it still fails, call read_project_file again; previous edits may have changed the file.`
    } else if (error && (tool === 'edit_document' || tool === 'edit_artifact' || tool === 'edit_artifact_section')) {
      output = `${error}\n\n${string(value?.hint) ?? 'Read the current document or section again and copy a unique text block exactly, including whitespace.'}\n\nUse the returned name and exact current text in the next edit call.`
    } else {
      output = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2)
    }
  }
  return { label, detail, output }
}
