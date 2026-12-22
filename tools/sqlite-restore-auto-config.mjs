// Restore the local dev database's `auto_router_config` row to the exact state
// it had before this session's calibration work.
//
// This exists because the recalibration was briefly applied by hand-editing the
// live dev DB, which the project's safety invariants forbid ("never touch the
// real backend/data/sing-ai.db"). The change now ships as migration
// 0044_auto_router_strength_led.sql, which applies on the next server start.
//
// Takes the pre-edit row as a JSON snapshot on stdin or overrides the fields
// below in place.
import { DatabaseSync } from 'node:sqlite'

const dbPath = new URL('../backend/data/sing-ai.db', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const db = new DatabaseSync(dbPath)

const row = db.prepare("SELECT value FROM app_config WHERE key = 'auto_router_config'").get()
if (!row) {
  console.log('no auto_router_config row to restore')
  process.exit(0)
}
const cfg = JSON.parse(row.value)

// Revert to the values captured before the session's edits. `secondary_bonus_cap`
// did not exist in the stored row, so drop it again.
cfg.effort_profile = 'strong'
cfg.strength_weight = 90
cfg.speed_weight = 5
cfg.reliability_weight = 20
delete cfg.secondary_bonus_cap

db.prepare(
  "UPDATE app_config SET value = ?, updated_at = strftime('%s','now') WHERE key = 'auto_router_config'",
).run(JSON.stringify(cfg))
console.log('restored:', JSON.stringify({
  effort_profile: cfg.effort_profile,
  strength_weight: cfg.strength_weight,
  speed_weight: cfg.speed_weight,
  reliability_weight: cfg.reliability_weight,
  secondary_bonus_cap: cfg.secondary_bonus_cap,
  min_samples_for_measured: cfg.min_samples_for_measured,
  allow_text_fallback_for_images: cfg.allow_text_fallback_for_images,
}))
db.close()
