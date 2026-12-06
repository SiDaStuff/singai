// Run clippy on the backend and summarize warnings+errors (Windows-friendly).
import { execFileSync } from 'node:child_process'

try {
  const out = execFileSync('cargo', ['clippy', '--lib'], {
    cwd: 'backend',
    env: { ...process.env, CARGO_TARGET_DIR: 'C:\\Users\\silas\\AppData\\Local\\Temp\\singai-backend-target' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  console.log('clippy ok')
} catch (e) {
  const text = String(e.stdout || '') + String(e.stderr || '')
  const lines = text.split('\n').filter((l) => /warning:|error:/.test(l))
  console.log(lines.slice(0, 40).join('\n') || '(no warning/error lines captured)')
}