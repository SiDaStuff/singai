// Strip the removed theme toggle from workspace consumers (Sidebar, SettingsModal,
// AdminPage). AuthShell was already updated. The workspace theme.tsx now only
// exposes `theme` (system-driven); these files still referenced the deleted
// `toggle`, so this removes those usages and the toggle UI blocks.
// Preserves the original EOL style of each file.
import { readFileSync, writeFileSync } from 'node:fs'

const targets = [
  {
    path: 'workspace/src/components/Sidebar.tsx',
    pairs: [
      ['  Moon,\n', ''],
      ['  Sun,\n', ''],
      ["import { useTheme } from '../lib/theme'\n", ''],
      ['  const { theme, toggle } = useTheme()\n', ''],
      [
        '          <button\n' +
          '            onClick={toggle}\n' +
          '            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-ink-700 hover:bg-surface-2"\n' +
          '          >\n' +
          "            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}\n" +
          "            {theme === 'dark' ? 'Light mode' : 'Dark mode'}\n" +
          '          </button>\n',
        '',
      ],
    ],
  },
  {
    path: 'workspace/src/components/SettingsModal.tsx',
    pairs: [
      ["import { useTheme } from '../lib/theme'\n", ''],
      ['  const { theme, toggle } = useTheme()\n', ''],
      [
        '          <div className="flex items-center justify-between">\n' +
          '            <span className="text-ink-700">Appearance</span>\n' +
          '            <button\n' +
          '              onClick={toggle}\n' +
          '              className="rounded-lg border border-surface-3 px-3 py-1.5 text-ink-700 hover:bg-surface-2"\n' +
          '            >\n' +
          "              {theme === 'dark' ? 'Dark' : 'Light'}\n" +
          '            </button>\n' +
          '          </div>\n',
        '',
      ],
    ],
  },
  {
    path: 'workspace/src/pages/AdminPage.tsx',
    pairs: [
      ["import { ThemeToggle } from '../components/AuthShell'\n", ''],
      ['          <ThemeToggle />\n', ''],
    ],
  },
]

let anyMiss = false
for (const t of targets) {
  const s = readFileSync(t.path, 'utf8')
  const eol = s.includes('\r\n') ? '\r\n' : '\n'
  const text = s.replace(/\r\n/g, '\n')
  let out = text
  let changed = false
  for (const [search, replace] of t.pairs) {
    const count = out.split(search).length - 1
    if (count === 1) {
      out = out.replace(search, replace)
      changed = true
    } else if (count === 0) {
      console.log(`MISS in ${t.path}: ${JSON.stringify(search.slice(0, 60))}`)
      anyMiss = true
    } else {
      console.log(`AMBIGUOUS (${count}) in ${t.path}: ${JSON.stringify(search.slice(0, 60))}`)
      anyMiss = true
    }
  }
  if (changed) {
    writeFileSync(t.path, out.replace(/\n/g, eol), 'utf8')
    console.log(`Patched ${t.path} (${eol === '\r\n' ? 'CRLF' : 'LF'})`)
  } else {
    console.log(`Unchanged ${t.path}`)
  }
}

if (anyMiss) process.exitCode = 1
