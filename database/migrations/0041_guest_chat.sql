-- Anonymous browser sessions need a stable server-side identity for abuse
-- controls, but chat content remains client-owned and is never stored here.
PRAGMA user_version = 41;

CREATE TABLE IF NOT EXISTS guest_inference_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guest_inference_events_user_created
    ON guest_inference_events(user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_guest_inference_events_created
    ON guest_inference_events(created_at);
