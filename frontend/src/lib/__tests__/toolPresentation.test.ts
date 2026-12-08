import { describe, expect, it } from 'vitest'
import { toolPresentation } from '../toolPresentation'
import { toolPresentation as desktopPresentation } from '../../../../workspace/src/lib/toolPresentation'
import { toolNarrative } from '../activity'
import { toolNarrative as desktopNarrative } from '../../../../workspace/src/lib/activity'

for (const [surface, present, narrative] of [
  ['web', toolPresentation, toolNarrative],
  ['desktop', desktopPresentation, desktopNarrative],
] as const) describe(`${surface} tool presentation`, () => {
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
    expect(command.detail).toBe('Exit code: 1')
    expect(command.output).toContain('one failed test')
    expect(command.output).toContain('wrong directory')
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
