// One-off: put the local dev database's Auto routing row back on the calibrated
// defaults (effort_profile=auto + the new strength-led weights). The row was
// saved by an earlier admin-UI session and would otherwise override the code
// defaults, since a stored `auto_router_config` JSON wins over `Default`.
import { DatabaseSync } from 'node:sqlite'

const dbPath = new URL('../backend/data/sing-ai.db', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const db = new DatabaseSync(dbPath)

const row = db.prepare("SELECT value FROM app_config WHERE key = 'auto_router_config'").get()
if (!row) {
  console.log('no auto_router_config row — code defaults already apply')
  process.exit(0)
}
const cfg = JSON.parse(row.value)
const before = {
  effort_profile: cfg.effort_profile,
  strength_weight: cfg.strength_weight,
  speed_weight: cfg.speed_weight,
  reliability_weight: cfg.reliability_weight,
}
cfg.effort_profile = 'auto'
cfg.strength_weight = 500
cfg.speed_weight = 25
cfg.reliability_weight = 15
cfg.secondary_bonus_cap = 25
db.prepare(
  "UPDATE app_config SET value = ?, updated_at = strftime('%s','now') WHERE key = 'auto_router_config'",
).run(JSON.stringify(cfg))
console.log('before:', JSON.stringify(before))
console.log('after :', JSON.stringify({
  effort_profile: cfg.effort_profile,
  strength_weight: cfg.strength_weight,
  speed_weight: cfg.speed_weight,
  reliability_weight: cfg.reliability_weight,
  secondary_bonus_cap: cfg.secondary_bonus_cap,
}))
db.close()
