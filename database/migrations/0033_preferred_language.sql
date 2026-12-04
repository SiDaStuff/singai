-- Per-account preferred language for the assistant. Stored as a short BCP-47-ish
-- tag (e.g. "en", "es", "fr", "zh-Hans", "ja"). Injected into the system prompt
-- so the model always answers in the user's language and never switches.
ALTER TABLE users ADD COLUMN preferred_language TEXT NOT NULL DEFAULT 'en';
