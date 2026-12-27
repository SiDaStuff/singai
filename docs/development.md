# Sing AI — Local Development Guide

This guide covers running Sing AI fully locally on a Windows machine.

## 1. Toolchain

- **Node.js ≥ 20** installed.
- **Rust** (stable) with `cargo`, `clippy`, `fmt`:
  ```
  winget install --id Rustlang.Rustup -e
  ```
  Restart your terminal so `cargo` is available.

## 2. Backend

```
cd backend
cargo run --bin sing-ai-backend
```

- Listens on `http://127.0.0.1:8080`.
- Creates `./data/sing-ai.db` and applies migrations automatically.
- Loads `backend/.env` automatically (real env vars override it). Create it from
  the template and fill in what you need:

```
copy backend/.env.example backend/.env
```

Example values:

```
SING_ENV=development
SING_DATA_DIR=./data
SING_TRIAL_TOTAL_LIMIT=10
SING_TRIAL_DAILY_LIMIT=5
SING_TRIAL_MAX_OUTPUT_TOKENS=1024
SING_TRIAL_MAX_CONCURRENT=3
SING_ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173
SING_ADMIN_EMAIL=you@example.com
SING_ADMIN_PASSWORD=your-local-admin-password
```

> Never commit your real `backend/.env`. It is git-ignored.

## 3. Frontend

```
cd frontend
npm install
npm run dev
```

- Vite serves on `http://localhost:5173`.
- `/api` and `/health` are proxied to the backend on `:8080` (see `vite.config.ts`).

## 4. Create the first administrator

Setup reads `SING_ADMIN_EMAIL` and `SING_ADMIN_PASSWORD` from `backend/.env`, so
no command-line secrets are needed:

```
cd backend
cargo run --bin admin_cli -- bootstrap-admin
```

(Or pass `--email` to override the email; if the password is unset the CLI
prompts on a TTY.)

## 4b. Logfare API-key inference (owner private testing)

By default, development uses the mock provider, so the whole UI is exercisable
with no credentials. To route the **`auto`** model through Logfare for
owner-authorized private testing, set a single API key in `backend/.env`:

```
LOGFARE_API_KEY=sk-...
LOGFARE_BASE_URL=https://logfare.ai/v1
LOGFARE_DEFAULT_MODEL=logfare/auto
```

- The key is read **only** in the Rust backend (never in the frontend, logs, or
  responses).
- The model selector still shows **`auto`**; the backend maps it to the internal
  `logfare/auto` and calls `POST /chat/completions` with streaming, Bearer auth,
  SSE parsing, cancellation, and Retry-After handling.
- This is a **single, owner-only** key for development; it is not shared with
  other users and is refused in production. Multi-user/shared-key inference and
  live production Logfare remain disabled.

Without `LOGFARE_API_KEY`, development falls back to the mock (no network).

## 5. Smoke-test the API

Register, log in, and chat:

```
# register
curl -X POST http://127.0.0.1:8080/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"password1234"}'

# login (saves the session cookie)
curl -c cookies.txt -X POST http://127.0.0.1:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"password1234"}'

# create a conversation
curl -b cookies.txt -X POST http://127.0.0.1:8080/api/conversations

# stream a chat (SSE)
curl -b cookies.txt -N -X POST http://127.0.0.1:8080/api/chat/stream \
  -H 'Content-Type: application/json' \
  -d '{"conversation_id":1,"model":"logfare/auto","content":"Hello!"}'
```

In development, `logfare/auto` is backed by the mock provider so the whole flow is exercisable.

## 6. Email verification (development)

In development the email sender writes the verification link to the **console**
(logs). Open the console output and follow the printed link (or call
`POST /api/auth/verify-email` with the raw token) to verify an address. This
development mechanism does not exist in production.

## 7. Tests

Backend (from `backend/`):

```
cargo fmt --check
cargo clippy --all-targets
cargo test
```

Frontend (from `frontend/`):

```
npm test
npm run build
npm run lint
```

Chat reliability regressions cover:

- Continuation appends to the same saved assistant message, including after a
  refresh or an internal answer reset. Terminal content covers only the new
  request; the browser preserves the earlier text.
- `create_document` saves the entire supplied file in one call. Reusing a name
  replaces the whole file. Read pagination limits the returned preview, not the
  saved document; JSON-encoded pages fit the 128 KiB bridge limit.
- Task tracking has a separate 64-call allowance so status updates do not use
  the work-tool budget. Execution checks actual outstanding task states before
  ending, persists plan status, and offers Continue if actionable work remains.

Focused checks (use an isolated backend target to avoid locking the live binary):

```powershell
cd frontend
npx vitest run src\lib\__tests__\localTools.test.ts src\lib\__tests__\taskEngine.test.ts src\pages\__tests__\ChatPageLocal.test.tsx
cd ..\backend
$env:CARGO_TARGET_DIR = 'C:\tmp\singai-test-target2'
cargo test --test api local_tool_bridge
cargo test --lib chat::stream::tests
```

### Streaming activity and parallel chat

Each tab keeps a separate run for each open conversation. The run owns its
stream, queue, stop handle and local tool handler. A queued follow-up waits for
the previous local write. Steering puts a direction first and stops the active
reply. Reloading the page clears unsent items. Runtime session state is separate
from the message history saved in IndexedDB.

| SSE event | Contract |
| --- | --- |
| `thinking_start` | Signals a live reasoning phase without disclosing text. An empty completed phase does not count as a step. |
| `thinking_summary` | Carries a provider-designated public summary or a model-authored public activity label. The equivalent field on a delegated tool event is `subagent.thinking_summary`. Clients discard text from the old `thinking` event and field. |
| `tool_progress` | Identifies a permitted draft by pass-local `index`. The call `id`, filename, measured line count, query or command can follow. A `cancelled` preview disappears without entering history. |
| `tool` | Starts or settles the actual operation. Optional `preparation_ms` measures time from the first observed preview to assembly of that call. Its result determines success. |
| `pass_rate` | Reports positive output tokens per second using a provider count and the elapsed model pass, including startup. Omitted for unmeasured or very short passes. |

Web and Workspace show the latest public topic on a single line. Select the
line for the available summary, or enable **Expand live thinking summaries**
under chat settings. With no public text, an active plan task is labeled
separately. Private reasoning can only start the phase. Chat streams accept
explicit summary deltas and typed `reasoning.summary` entries. Interactive
Responses requests ask for a summary even when no tools are enabled or the
provider chooses the default effort. The adapter can retry once without it
if the endpoint rejects it. A model can also start a pass with short
`[[focus:TOPIC]]` lines in the reply language. These labels never invoke a
tool, enter the answer or expose the provider's private reasoning fields.

Some providers stream text before they release native tool arguments. On
streamed requests with tools, the adapter accepts leading `[[sing:TOOL]]` or
`[[sing:TOOL|FILENAME]]` notices from the model. They only announce a draft.
The adapter links a matching native call to the same row and drops notices
from the answer. A notice cannot invoke a tool or authorize an operation.
Only actual body fragments advance line counts. If everything arrives in a
single frame, the summary keeps total turn time without attributing the
preceding silence to a specific tool.

### Artifacts and local Python

The Source view, Copy source and file export use the saved document. Only the
isolated preview gets the storage shim, internal link handling and embedded
sibling scripts or styles. Standalone CSS opens on its source with an optional
sample. Select Run to execute standalone JavaScript. Single-document edits
read and write the current source in one IndexedDB transaction. When an
exact section match fails, whitespace matching locates the original span and
preserves all unrelated bytes.

Both Vite builds serve the same pinned Pyodide files from the installed npm
package. The interpreter starts in a fresh worker inside an opaque frame.
Keep the dedicated frame headers in `frontend/public/_headers` and the
native `sing-sandbox` protocol in sync with `public/sandbox/index.html`.
Only optional packages need third-party network access. The execution clock
starts after setup. Python receives complete files from this chat, newest
first, up to 4 MiB combined. `omitted_artifacts` lists any files that did
not fit. Use the paginated artifact tools to read those files.

From `frontend`, `node e2e/runtime.mjs` tests a production bundle in Edge.
Add `--packages` for the online NumPy check. The optional `--android` mode
expects a WebView test host on CDP port 39222, with port 38419 reversed to
this machine. Map `https://tauri.localhost/` to the test server and
`https://sing-sandbox.localhost/` to its `/sandbox/index.html` route.
Use a disposable profile. The harness never needs an account or a live API.

### Built-in skills

Migration `0046_skill.sql` registers `skill` as a default-on tool. Its 40
Markdown guides are compiled into the server from
`backend/src/tools/definitions/skill/`. Each guide has a stable ID in
`library.rs`. To add one, add the corresponding Markdown file and catalog
entry, then rebuild the backend. The tool accepts only a catalog name such
as `{"name":"design"}`. It cannot access arbitrary files or URLs.

The initial request advertises the tool and its catalog of IDs. Only a
model-initiated call can load a guide. No topic matching or website-specific
prompt injection runs on the server. Administrators can disable Skills
for everyone or for individual users. A request such as “Do not use skills”
also disables the tool for the turn. Background organization skips skills.

The server reports successful loads through `tool` events with the skill name.
Only the model receives the guide. Repeating the same request in one turn
returns a short acknowledgment. Loading a guide alone never counts as a
completed task.

| Task | Guide IDs and source documents |
| --- | --- |
| Interfaces and games | [`design`](../backend/src/tools/definitions/skill/design.md), [`accessibility`](../backend/src/tools/definitions/skill/accessibility.md), [`games`](../backend/src/tools/definitions/skill/games.md) |
| Software engineering | [`coding`](../backend/src/tools/definitions/skill/coding.md), [`debugging`](../backend/src/tools/definitions/skill/debugging.md), [`testing`](../backend/src/tools/definitions/skill/testing.md), [`architecture`](../backend/src/tools/definitions/skill/architecture.md), [`databases`](../backend/src/tools/definitions/skill/databases.md), [`operations`](../backend/src/tools/definitions/skill/operations.md) |
| Research and learning | [`research`](../backend/src/tools/definitions/skill/research.md), [`science`](../backend/src/tools/definitions/skill/science.md), [`math`](../backend/src/tools/definitions/skill/math.md), [`teaching`](../backend/src/tools/definitions/skill/teaching.md) |
| Data and reporting | [`analysis`](../backend/src/tools/definitions/skill/analysis.md), [`visualization`](../backend/src/tools/definitions/skill/visualization.md), [`spreadsheets`](../backend/src/tools/definitions/skill/spreadsheets.md), [`documents`](../backend/src/tools/definitions/skill/documents.md), [`presentations`](../backend/src/tools/definitions/skill/presentations.md) |
| Writing and language | [`writing`](../backend/src/tools/definitions/skill/writing.md), [`editing`](../backend/src/tools/definitions/skill/editing.md), [`creative_writing`](../backend/src/tools/definitions/skill/creative_writing.md), [`translation`](../backend/src/tools/definitions/skill/translation.md), [`summarization`](../backend/src/tools/definitions/skill/summarization.md), [`email`](../backend/src/tools/definitions/skill/email.md) |
| Projects and business | [`planning`](../backend/src/tools/definitions/skill/planning.md), [`product`](../backend/src/tools/definitions/skill/product.md), [`marketing`](../backend/src/tools/definitions/skill/marketing.md), [`support`](../backend/src/tools/definitions/skill/support.md), [`career`](../backend/src/tools/definitions/skill/career.md) |
| Media | [`images`](../backend/src/tools/definitions/skill/images.md), [`video`](../backend/src/tools/definitions/skill/video.md), [`audio`](../backend/src/tools/definitions/skill/audio.md) |
| Everyday planning | [`travel`](../backend/src/tools/definitions/skill/travel.md), [`shopping`](../backend/src/tools/definitions/skill/shopping.md), [`cooking`](../backend/src/tools/definitions/skill/cooking.md), [`fitness`](../backend/src/tools/definitions/skill/fitness.md), [`budgeting`](../backend/src/tools/definitions/skill/budgeting.md) |
| Specialist information | [`health`](../backend/src/tools/definitions/skill/health.md), [`legal`](../backend/src/tools/definitions/skill/legal.md), [`finance`](../backend/src/tools/definitions/skill/finance.md) |

### Tasks and Workspace

Use `complete_task` for verified work, including a task that is still `ready`.
Send `plan_id`, `task_id` and a concrete `summary`. The optional `also_completed`
array accepts up to 31 more `{ task_id, summary }` entries in dependency order.
The client checks every entry before saving the plan in one IndexedDB transaction.
An unchanged retry leaves the version and unread indicators alone. Use `update_task`
for meaningful progress changes or blockers.

The chat header and sidebar both open Workspace. New plans, plan revisions,
completed tasks and saved artifacts mark the corresponding tab unread for that
account and conversation. Viewing the expanded tab clears its dot.

Ship the server and the two interfaces together for full activity support.
Configure `SING_TRIAL_MAX_CONCURRENT` to change the signup default of three.
Guest accounts start with one slot. The authentication throttle is per process.
Only add a socket peer to `SING_TRUSTED_PROXY_IPS` when that proxy overwrites
`X-Real-IP` and the backend is protected from direct access.

Run these browser checks from `frontend` after building both interfaces. They
use local servers with simulated events and a temporary browser profile.

```powershell
node e2e/parallel-chat.mjs --tasks --production
node e2e/parallel-chat.mjs --activity --production
node e2e/parallel-chat.mjs --production
node e2e/website-workflow.mjs --production --existing
node e2e/audit-smoke.mjs
```

## 8. Database admin (CLI)

```
# backup (consistent snapshot via VACUUM INTO)
cargo run --bin admin_cli -- backup --out backup.db

# restore
cargo run --bin admin_cli -- restore --input backup.db
```

Migrations are applied automatically on startup. To inspect applied migrations at
runtime, the server logs their application; you can also query
`_sqlx_migrations` in the DB directly.