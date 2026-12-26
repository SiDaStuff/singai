-- Recurring chat credit remains denominated in micro-credits. Preserve configured
-- amounts, explicit opt-outs, manual grants, and all previous ledger records.
-- NULL means inherit the shared default. Zero explicitly disables a weekly grant.
ALTER TABLE credit_allowances ADD COLUMN weekly_amount INTEGER CHECK (weekly_amount >= 0);
UPDATE credit_allowances SET weekly_amount = monthly_amount;
ALTER TABLE credit_allowances DROP COLUMN monthly_amount;
ALTER TABLE credit_allowances ADD COLUMN five_hour_amount INTEGER CHECK (five_hour_amount >= 0);
ALTER TABLE credit_allowances ADD COLUMN weekly_images INTEGER CHECK (weekly_images >= 0);
INSERT OR IGNORE INTO app_config (key, value)
SELECT 'credit_default_weekly_allowance', value FROM app_config WHERE key='credit_default_monthly_allowance';
INSERT OR IGNORE INTO app_config (key, value) VALUES
    ('credit_default_weekly_allowance','0'),
    ('credit_default_five_hour_allowance','0'),
    ('credit_default_weekly_images','10');

-- Keep outstanding old lots spendable until their original expiry. Treat an
-- already-issued monthly grant as this week's grant to avoid a second payment.
INSERT OR IGNORE INTO credit_initializations (user_id, period_key, amount)
SELECT user_id, date('now','-6 days','weekday 1'), original_amount
FROM credit_lots WHERE source='monthly_allowance' AND expires_at > unixepoch();

CREATE INDEX idx_credit_recent ON credit_reservations(user_id, status, updated_at);

-- One shared policy for the account, reservation, and admin views. A zero
-- global five-hour setting derives a limit from the weekly plan. A small plan
-- can still reserve one typical pass. Grants-only accounts have no extra cap.
CREATE VIEW account_credit_limits AS
WITH plans AS (
    SELECT u.id AS user_id, u.role='guest' AS guest,
        COALESCE(a.enabled,1) AS enabled,
        COALESCE(a.weekly_amount,(SELECT CAST(value AS INTEGER) FROM app_config WHERE key='credit_default_weekly_allowance'),0) AS weekly,
        COALESCE(a.five_hour_amount,(SELECT CAST(value AS INTEGER) FROM app_config WHERE key='credit_default_five_hour_allowance'),0) AS short_limit,
        COALESCE(a.weekly_images,(SELECT CAST(value AS INTEGER) FROM app_config WHERE key='credit_default_weekly_images'),10) AS images
    FROM users u LEFT JOIN credit_allowances a ON a.user_id=u.id
)
SELECT user_id, NOT guest AND enabled AS enabled,
       CASE WHEN guest OR NOT enabled THEN 0 ELSE weekly END AS weekly,
       CASE WHEN guest THEN 0 WHEN short_limit>0 THEN short_limit
            WHEN NOT enabled OR weekly<=0 THEN 0
            ELSE MIN(weekly,MAX(5000000,weekly/5)) END AS five_hour,
       CASE WHEN guest THEN 0 ELSE images END AS images
FROM plans;

-- Each row contains counts only. No image data, prompts or URLs are stored.
CREATE TABLE image_credit_reservations (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    week_start INTEGER NOT NULL,
    operation TEXT NOT NULL,
    requested INTEGER NOT NULL CHECK(requested BETWEEN 1 AND 4),
    delivered INTEGER CHECK(delivered BETWEEN 0 AND requested),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX idx_image_credit_week ON image_credit_reservations(user_id,week_start);

PRAGMA user_version = 45;
