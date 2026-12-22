// Temporary verification: apply migration 0044 to a throwaway DB holding a
// pre-calibration auto_router_config row, and confirm only the recalibrated
// fields change.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const path = join(tmpdir(), 'singai-mig-check.db')
rmSync(path, { force: true })
const db = new DatabaseSync(path)

db.exec(
  'CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))',
)

const before = {
  effort_profile: 'strong',
  vision_bonus: 60,
  strength_weight: 90,
  speed_weight: 5,
  reliability_weight: 20,
  candidate_count: 3,
  min_samples_for_measured: 1,
  allow_text_fallback_for_images: true,
  fallback_model: '',
}
const insert = db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?)')
insert.run('auto_router_config', JSON.stringify(before))
insert.run('default_model', 'logfare/auto')

db.exec(readFileSync('database/migrations/0044_auto_router_strength_led.sql', 'utf8'))

const after = JSON.parse(
  db.prepare("SELECT value FROM app_config WHERE key = 'auto_router_config'").get().value,
)
const other = db.prepare("SELECT value FROM app_config WHERE key = 'default_model'").get().value

console.log('after    :', JSON.stringify(after))
console.log('other key:', other)

const expected = {
  ...before,
  effort_profile: 'auto',
  strength_weight: 500,
  speed_weight: 25,
  reliability_weight: 15,
  secondary_bonus_cap: 25,
}
const same =
  JSON.stringify(after) === JSON.stringify(expected) && other === 'logfare/auto'
console.log(same ? 'PASS: only the recalibrated fields changed' : 'FAIL: unexpected row state')
db.close()
rmSync(path, { force: true })
process.exit(same ? 0 : 1)
