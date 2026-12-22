// One-off read-only inspection of the local dev database for Auto calibration.
import { DatabaseSync } from 'node:sqlite'

const dbPath = new URL('../backend/data/sing-ai.db', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const db = new DatabaseSync(dbPath, { readOnly: true })

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
console.log('tables:', tables.map((t) => t.name).join(', '))

console.log('\n-- models (id, provider, identifier, caps, window, tools, manual_strength, sort) --')
for (const m of db
  .prepare(
    'SELECT id, provider, model_identifier, capabilities, context_window, supports_tools, manual_strength, sort_order, input_modalities, is_default, enabled FROM models ORDER BY manual_strength DESC',
  )
  .all()) {
  console.log(
    [
      m.id,
      m.provider,
      m.model_identifier,
      `caps=${m.capabilities}`,
      `win=${m.context_window}`,
      `tools=${m.supports_tools}`,
      `str=${m.manual_strength}`,
      `sort=${m.sort_order}`,
      `img=${/image/.test(m.input_modalities ?? '')}`,
      `def=${m.is_default}`,
      `on=${m.enabled}`,
    ].join(' | '),
  )
}

try {
  console.log('\n-- model_scores --')
  for (const s of db.prepare('SELECT * FROM model_scores ORDER BY model_id').all()) {
    console.log(JSON.stringify(s))
  }
} catch (e) {
  console.log('model_scores:', e.message)
}
db.close()
