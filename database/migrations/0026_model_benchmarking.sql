-- 0026_model_benchmarking.sql
-- Additive migration.
--
-- Automatic model benchmarking. Auto mode ranks candidate models with a
-- deterministic rule table today; this adds MEASURED inputs so the pick reflects
-- how each model actually behaves on this deployment:
--
--   * model_probe_results — one row per (model, probe prompt, run). Records whether
--     the model responded at all, whether its answer was graded correct, latency,
--     output tokens, throughput and the error class on failure. No prompt text and
--     no model output is stored, so the table never holds conversation content.
--   * model_scores — the rolled-up, time-decayed score per model (strength /
--     speed / reliability, 0..100) plus the underlying averages, refreshed after
--     each probe run. Auto reads this table when ranking.
--
-- Also fixes the tool surface: several registered tools are stubs or cannot work
-- on this deployment, yet they were offered to the model because a tool with no
-- seed row silently defaulted to ENABLED. Every registered tool now gets an
-- explicit row and an explicit enabled value, and the always-failing ones are
-- turned off. `document_creation` (a PDF/DOCX stub that always errors) is removed
-- from the registry in code; its row is deleted here so admins don't see a dead
-- toggle next to the working `create_document` tool.
--
-- Idempotent and non-destructive: it only inserts/updates tool configuration and
-- creates the two benchmarking tables.

PRAGMA user_version = 26;

-- ---------------------------------------------------------------------------
-- Probe results (raw samples; pruned by age)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_probe_results (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id         INTEGER NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL,
    model_identifier TEXT NOT NULL,
    probe_id         TEXT NOT NULL,            -- stable probe identifier
    responded        INTEGER NOT NULL,         -- 1 = produced non-empty content
    passed           INTEGER NOT NULL,         -- 1 = answer graded correct
    latency_ms       INTEGER,                  -- wall time for the completion
    output_tokens    INTEGER,                  -- provider-reported or estimated
    tokens_per_sec   REAL,                     -- output tokens / latency
    error_class      TEXT,                     -- timeout | auth | rate_limit | http | empty | other
    created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_probe_results_model
    ON model_probe_results(model_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_probe_results_created
    ON model_probe_results(created_at DESC);

-- ---------------------------------------------------------------------------
-- Rolled-up scores (one row per model)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_scores (
    model_id          INTEGER PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
    strength          REAL NOT NULL DEFAULT 0,   -- 0..100 graded-accuracy
    speed             REAL NOT NULL DEFAULT 0,   -- 0..100 throughput
    reliability       REAL NOT NULL DEFAULT 0,   -- 0..100 responded cleanly
    samples           INTEGER NOT NULL DEFAULT 0,
    avg_latency_ms    REAL,
    avg_tokens_per_sec REAL,
    updated_at        INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- Tool surface: explicit rows + explicit enabled values for every registered
-- tool (a missing row used to mean "enabled", which silently exposed stubs).
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO tools (tool_id, display_name, description, enabled, default_enabled_for_user, max_calls_per_turn, timeout_seconds)
VALUES
    ('create_document', 'Create document', 'Create a persistent text document/file in the browser workspace.', 1, 1, 5, 30),
    ('read_document',   'Read document',   'Read a document created earlier in this conversation.', 1, 1, 5, 30),
    ('edit_document',   'Edit document',   'Make a targeted text replacement in a document.', 1, 1, 5, 30),
    ('create_task_plan','Create task plan','Create a multi-step task plan for the current work.', 1, 1, 5, 10),
    ('get_task_plan',   'Get task plan',   'Read the current task plan.', 1, 1, 5, 10),
    ('update_task',     'Update task',     'Update a task''s status in the current plan.', 1, 1, 5, 10),
    ('complete_task',   'Complete task',   'Mark a task complete with its result summary.', 1, 1, 5, 10),
    ('revise_task_plan','Revise task plan','Add or change tasks in the current plan.', 1, 1, 5, 10),
    ('cancel_task_plan','Cancel task plan','Cancel the current task plan.', 1, 1, 5, 10),
    ('begin_task_execution','Begin task execution','Declare the scope of work the turn will perform.', 1, 1, 5, 10),
    -- Always-failing / infra-gated tools: OFF until the operator turns them on.
    ('python_sandbox',  'Python sandbox',  'Run Python in a subprocess. OFF: no interpreter is guaranteed on the server.', 0, 0, 2, 30),
    ('generate_video',  'Generate video',  'Generate a video with a configured video model. OFF: no video model configured.', 0, 0, 2, 600),
    ('delegate_to_agent','Delegate to subagent','Run a subtask in a specialist subagent. OFF: all work goes through the main agent.', 0, 0, 2, 70);

-- Binary/PDF parsing is not implemented, so file_analysis fails on the files users
-- most often attach. Keep the row (admins can enable it) but stop offering it by
-- default so the model doesn't call it on a PDF and burn a turn.
UPDATE tools SET enabled = 0, updated_at = unixepoch() WHERE tool_id = 'file_analysis';

-- The PDF/DOCX/XLSX stub duplicated the real (working) `create_document` tool and
-- always reported "not available". Remove its admin row entirely.
DELETE FROM tools WHERE tool_id = 'document_creation';
