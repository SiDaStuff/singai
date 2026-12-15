PRAGMA user_version = 42;

ALTER TABLE users ADD COLUMN google_subject TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_subject
    ON users(google_subject) WHERE google_subject IS NOT NULL;

CREATE TABLE IF NOT EXISTS google_oauth_flows (
    state_hash       TEXT PRIMARY KEY,
    nonce_hash       TEXT NOT NULL,
    code_verifier    TEXT NOT NULL,
    poll_secret_hash TEXT NOT NULL,
    user_id          INTEGER REFERENCES users(id) ON DELETE CASCADE,
    intent           TEXT NOT NULL CHECK (intent IN ('signup', 'login')),
    client_type      TEXT NOT NULL CHECK (client_type IN ('web', 'desktop')),
    terms_accepted   INTEGER NOT NULL DEFAULT 0,
    personality      TEXT NOT NULL DEFAULT 'balanced',
    personalization  INTEGER NOT NULL DEFAULT 1,
    status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
    result_user_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
    failure_code     TEXT,
    expires_at       INTEGER NOT NULL,
    created_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_google_oauth_flows_expiry
    ON google_oauth_flows(expires_at);
