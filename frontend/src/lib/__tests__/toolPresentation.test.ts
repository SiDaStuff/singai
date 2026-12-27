import { describe, expect, it } from 'vitest'
import { toolPresentation } from '../toolPresentation'
import { commandResultForModel } from '../../../../workspace/src/lib/agentTools'
import { toolPresentation as desktopPresentation } from '../../../../workspace/src/lib/toolPresentation'
import { toolNarrative } from '../activity'
import { toolNarrative as desktopNarrative } from '../../../../workspace/src/lib/activity'

for (const [surface, present, narrative] of [
  ['web', toolPresentation, toolNarrative],
  ['desktop', desktopPresentation, desktopNarrative],
] as const) describe(`${surface} tool presentation`, () => {
  it('names skills without rendering guide contents or malformed names', () => {
    expect(narrative('skill', { name: 'design' })).toBe('Using design skill')
    expect(narrative('skill', { name: 'creative_writing' })).toBe('Using creative writing skill')
    expect(narrative('skill', { name: 'design\nGuide text' })).toBe('Using a skill')
    for (const result of ['Private guide', { result: { name: 'design', content: 'Private guide' } }]) {
      expect(present('skill', { name: 'design' }, result)).toEqual({ label: 'Using design skill' })
    }
  })

  it('shows only newly completed tasks and their actual results', () => {
    const result = present('complete_task', {}, JSON.stringify({
      ok: true, completed: ['a', 'b'], plan: { tasks: [
        { id: 'a', title: 'Research', status: 'completed', result: 'Reviewed 5 sources' },
        { id: 'b', title: 'Write', status: 'completed', result: 'Saved notes' },
        { id: 'c', title: 'Unrelated', status: 'ready' },
      ] },
    }))
    expect(result.label).toBe('Completed 2 tasks')
    expect(result.output).toBe('Research — Reviewed 5 sources\nWrite — Saved notes')
  })

  it('shows a paged filename and actual source lines, never edit statistics', () => {
    const result = present('read_project_file_page', { path: 'src/page.ts', start_line: 240, end_line: 300 }, {
      ok: true, result: { file: 'src/page.ts', start_line: 240, end_line: 241, total_lines: 980, truncated: true, lines: ['const first = 1', 'const second = 2'] },
    })
    expect(result.label).toBe('Reading src/page.ts')
    expect(result.detail).toBe('Lines 240–241 of 980 (truncated)')
    expect(result.detail).not.toContain('+0')
    expect(result.output).toBe('src/page.ts\n240: const first = 1\n241: const second = 2')
  })

  it('can name a result-only file and handles empty pages', () => {
    expect(present('read_project_file_page', {}, JSON.stringify({ file: 'empty.rs', start_line: 1, end_line: 0, total_lines: 0, lines: [] })))
      .toMatchObject({ label: 'Reading empty.rs', detail: 'No lines returned · 0 total lines' })
  })

  it('preserves real edit statistics and command diagnostics', () => {
    expect(present('edit_file', { path: 'src/main.rs' }, { start_line: 14, added: 3, removed: 2 }))
      .toMatchObject({ label: 'Editing src/main.rs', detail: 'Line 14 · +3 −2' })
    const command = present('run_command', { command: 'npm test' }, { ok: false, exit_code: 1, stdout: 'one failed test', stderr: 'wrong directory' })
    expect(command.detail).toBe('wrong directory')
    expect(command.output).toContain('Exit code: 1')
    expect(command.output).toContain('one failed test')
    expect(command.output).toContain('wrong directory')
  })

  it('previews the real command error and keeps shell metadata out of the activity', () => {
    const failed = { change_tracking: 'outside review', command: 'python -', exit_code: 1, ok: false,
      stderr: '  File "<stdin>", line 1\n    ' + 'x'.repeat(180) + '\n    ^\nSyntaxError: unterminated string literal', stdout: 'started' }
    for (const result of [JSON.stringify(failed), { ok: false, result: failed }]) {
      const row = present('run_command', {}, result)
      expect(row.label).toContain('python -')
      expect(row.detail).toBe('SyntaxError: unterminated string literal')
      expect(row.output).toContain('started')
      expect(row.output).not.toContain('change_tracking')
    }
    expect(present('run_command', {}, { exit_code: 2, stderr: 'npm warn config', stdout: 'Building...\na.ts(1,4): error TS2304: Missing name' }).detail)
      .toContain('TS2304')
  })

  it('names other project tools with concrete arguments', () => {
    expect(narrative('read_multiple_files', { paths: ['src/a.ts', 'src/b.ts'] })).toBe('Reading src/a.ts, src/b.ts')
    expect(narrative('project_find', { query: 'render', in_dir: 'src' })).toBe('Finding "render" in src')
    expect(narrative('list_project_files', { dir: 'backend' })).toBe('Listing backend')
    expect(present('run_command', { command: 'npm run dev' }, { background: true, pid: 12 }).detail).toBe('Started in background · PID 12')
  })

  it('keeps plain-text and null results safe', () => {
    expect(present('calculator', {}, '4').output).toBe('4')
    expect(present('read_project_file', { path: 'src/missing.ts' }, 'Missing file').output).toBe('Missing file')
    expect(present('calculator', {}, 'null').output).toBe('null')
  })
})

it('keeps the local command log and sends a bounded excerpt with the diagnostic and exit code', () => {
  const noise = 'x'.repeat(30000)
  const log = 'begin\n' + noise + '\nmain.ts(14,7): error TS2304: Missing name\n' + noise + '\nend'
  const captured = { ok: false, exit_code: 2, stdout: log, stderr: '\u0000'.repeat(64000) }
  const sent = commandResultForModel(captured)
  expect(sent).toMatchObject({ ok: false, exit_code: 2, truncated: true })
  expect(sent.stdout).toMatch(/^begin[\s\S]*characters omitted[\s\S]*error TS2304[\s\S]*end$/)
  expect(new TextEncoder().encode(JSON.stringify(sent)).length).toBeLessThan(128 * 1024)
  expect(captured.stdout).toBe(log)
  expect(commandResultForModel({ ok: true, stdout: 'Done' })).toEqual({ ok: true, stdout: 'Done' })
})
