# Sing AI

**Sing AI** is a multi-model AI chat platform by Sing Developments. It provides registration, login, chat with AI models (mock in this milestone), conversation management, an admin dashboard, per-user trial quotas, first-party tools, and model-driven orchestration.

> One assistant. Many capabilities. Reliability, security, polish, and a maintainable architecture are priorities.

## Stack

| Layer | Technology |
|---|---|
| Frontend | React, Vite, TypeScript, Tailwind CSS, Lucide icons |
| Backend | Rust, Axum, Tokio, SQLx, SQLite, Tower, Serde, Tracing |
| Hosting | Cloudflare Pages (frontend), Oracle Cloud Ampere A1 (backend) |

## Repository layout

```
sing-ai/
├── backend/            # Rust/Axum API
│   ├── src/
│   │   ├── admin/      #   admin services + analytics + audit
│   │   ├── auth/       #   password, sessions, tokens, email
│   │   ├── chat/       #   conversations, messages, streaming generator
│   │   ├── config/     #   environment configuration
│   │   ├── database/   #   pool init + migrations
│   │   ├── errors/     #   safe error responses
│   │   ├── middleware/ #   session-auth extractors
│   │   ├── models/     #   model catalog + access
│   │   ├── providers/  #   mock / logfare / freeinference adapters
│   │   ├── routes/     #   axum route handlers
│   │   ├── usage/      #   quotas, reservations, accounting
│   │   ├── bin/admin_cli.rs  #   admin bootstrap + backup/restore
│   │   ├── lib.rs / main.rs
│   └── tests/api.rs    #   integration tests
├── database/migrations/ # SQLx migrations
├── frontend/           # React/Vite app
└── deployment/         # nginx, systemd, scripts
```

The `backend` crate is split into a library (`sing_ai_backend`) and two binaries: the server (`sing-ai-backend`) and the access-restricted admin CLI (`admin_cli`).

## Prerequisites

- **Node.js** ≥ 20 (Rust toolchain is MSVC; see below)
- **Rust** stable with `cargo`, `clippy`, `fmt`. On Windows install via:
  ```
  winget install --id Rustlang.Rustup -e
  ```
  then restart your shell so `cargo` is on `PATH`.

## Running locally (Windows)

Local configuration uses **`.env` files** loaded automatically at startup — no
need to type passwords, secrets, or API keys on the command line.

1. Create `backend/.env` from the template:
   ```
   copy backend/.env.example backend/.env
   ```
   (On PowerShell: `Copy-Item backend/.env.example backend/.env`.) Fill in values;
   `backend/.env` is git-ignored and is not used in production.
2. Create `frontend/.env.local` from `frontend/.env.example` (optional; each
   value has a commented default).

The backend loads `backend/.env` (or the current directory's `.env`) for **both**
the server and the admin CLI. Real process-environment variables always override
file values.

### 1. Migrations & database

Migrations run automatically on server startup. The local database lives at `./data/sing-ai.db` (SQLite, WAL mode). No manual step is required, but you can verify:

```
cargo sqlx migrate info          # if sqlx-cli installed
```

### 2. Backend

```
cd backend
cargo run --bin sing-ai-backend
```

The API listens on `http://127.0.0.1:8080`. Configuration is via environment variables (see `src/config/mod.rs`); a `.env` file in `backend/` is auto-loaded for local development.

| Variable | Default | Notes |
|---|---|---|
| `SING_ENV` | `development` | `production` disables the mock provider |
| `DATABASE_URL` | `sqlite:./data/sing-ai.db` | Or `SING_DATA_DIR` + default file name |
| `SING_TRIAL_TOTAL_LIMIT` | `10` | Trial request allowance per new account |
| `SING_TRIAL_DAILY_LIMIT` | `5` | Daily allowance |
| `SING_TRIAL_MAX_OUTPUT_TOKENS` | `1024` | |
| `SING_TRIAL_MAX_CONCURRENT` | `3` | Simultaneous replies per registered account. Guest accounts keep one slot. |
| `SING_TRUSTED_PROXY_IPS` | empty | Comma-separated socket peer IPs permitted to supply `X-Real-IP` for authentication throttles. Only list proxies that overwrite this header and restrict direct access. The bundled systemd unit sets `127.0.0.1` for the bundled nginx config. Without this setting, all clients behind one reverse proxy share its throttle. |
| `SING_ALLOWED_ORIGINS` | `http://localhost:5173,...` | Credentialed CORS allow-list |
| `SING_CREDENTIAL_MASTER_KEY` | — | 64 hex chars; encrypts provider credentials when live providers are used |
| `SING_SMTP_*` | — | Production email delivery |

### 3. Frontend

```
cd frontend
npm install
npm run dev
```

Vite serves on `http://localhost:5173` and proxies `/api` to the backend on `:8080`.

## Creating the first administrator

Administrator privileges are granted **only** through the CLI (never via an API
endpoint a normal user could call). The command reads `SING_ADMIN_EMAIL` and
`SING_ADMIN_PASSWORD` from `backend/.env` (or the process environment); the
password is never stored in plaintext and never printed.

Put these in `backend/.env`:

```
SING_ADMIN_EMAIL=you@example.com
SING_ADMIN_PASSWORD=your-strong-password
```

Then run:

```
cd backend
cargo run --bin admin_cli -- bootstrap-admin
```

> The `--email` flag still works as an override. If `SING_ADMIN_PASSWORD` is
> empty and a TTY is present, the CLI prompts for the password instead.

## Tests

### Backend

```
cd backend
cargo fmt --check
cargo clippy --all-targets
cargo test
```

Tests cover registration, login/logout, session expiry, email verification, role enforcement, model access, trial/daily/concurrent quotas (with refund-on-upstream-failure), conversation ownership, admin actions, and the full mock chat stream.

### Frontend

```
cd frontend
npm test
npm run build      # production build (tsc -b && vite build)
```

Frontend tests cover the register form validation and the Markdown renderer.

## Deployment (production)

Production targets **Linux ARM64** (Oracle Cloud Ampere A1). See:

- `deployment/systemd/sing-ai.service` — systemd unit (running backend as `sing-ai`)
- `deployment/nginx/sing-ai-nginx.conf` — reverse proxy, TLS termination, SSE streaming support
- `deployment/scripts/` — backup / restore / deploy helpers

The backend binds to `127.0.0.1:8080` in production; nginx proxies `alpha.singdevelopments.com` to it. Runs as the `sing-ai` unprivileged user, data under `/var/lib/sing-ai/`.

### Backups

Because SQLite runs in WAL mode, copying the `.db` file alone is **not** a valid backup. Use the CLI's `backup`/`restore` commands, which use SQLite's online `VACUUM INTO` (consistent snapshot) and full table-copy restore with integrity checks:

```
cargo run --bin admin_cli -- backup --out /var/lib/sing-ai/backups/sing-ai-$(date +%F).db
sqlite3 /var/lib/sing-ai/backups/sing-ai-$(date +%F).db "PRAGMA integrity_check;"
```

See `deployment/scripts/` for a cron-friendly wrapper and documentation.

## Security model

- **Passwords**: Argon2id (default params, OS-RNG salt). Only the PHC hash is stored.
- **Sessions**: 32-byte random tokens; only SHA-256 hashes are stored. HttpOnly, Secure, SameSite=Lax cookies; Bearer header also accepted.
- **Quotas**: enforced **server-side** in atomic SQLite transactions with a reservation-based accounting model (concurrency slot + trial/daily counters). A failed upstream that was never accepted is refunded; user-cancelled requests count once.
- **Model access**: per-user grants enforced at request time; a user can never reach an un-granted model.
- **Admin**: every sensitive admin action is audit-logged. Role changes happen only through the CLI.
- **Providers**: a provider abstraction; live Logfare inference is disabled until a compliant App Integrations authorization is configured. The mock provider is registered **only** in `development`. FreeInference is not registered in any environment pending a compliant authorization method.
- **Errors**: internal details (SQL, panics, provider internals) are never leaked; a stable `request_id` correlates logs.

## Trial usage policy

Every new account gets a restricted trial allowance (configurable). A **request consumes trial allowance when it is actually served.** If the upstream provider never accepts the request (connection failure before any response), the allowance is refunded. User-initiated cancels count once.

Trial allowances are internal to Sing AI and are separate from any provider billing. We never advertise provider inference as free.

## Notes / known simplifications

- Regeneration ("Regenerate") currently re-sends the last user message (the backend has no role-based rewrite yet).
- Provider credential encryption (AES-GCM) is implemented and tested but unused until live providers are authorized.
- On client disconnect the backend settles the reservation as **cancelled** to free the concurrency slot; a completed run persists full content.