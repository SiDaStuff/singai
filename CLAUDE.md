# Sing AI — project conventions

Private multi-model chat app. Rust/Axum/SQLite stateless backend (this repo), React/Vite/TS/Tailwind local-first frontend. See `../.claude/projects/.../memory/sing-ai.md` for deep architecture context.

## Testing & development efficiency — follow these rules

Development time is spent **fixing/building Sing AI**, not watching for tests to finish.

1. **Run only the relevant targeted tests** for the code you changed (e.g. `npx vitest run src/lib/__tests__/taskEngine.test.ts`, `cargo test --test api local_tool_bridge`). Never re-run the whole suites after every small change.
2. **Run full suites + lint + production build ONCE**, at final verification only:
   - Frontend: `npx vitest run` (then `npm run lint`, `npm run build`).
   - Backend (in `backend/`): `CARGO_TARGET_DIR=/tmp/singai-test-target2 cargo test`, then `cargo fmt --check`, `cargo clippy --all-targets`, `cargo build --bin sing-ai-backend`.
   - Use `CARGO_TARGET_DIR=/tmp/singai-test-target2` — the developer's live backend on 8080 locks `backend/target/debug/sing-ai-backend.exe`.
3. **Run browser E2E only when it meaningfully verifies the feature**, not repeatedly with no code change. Isolated Edge runner (from `frontend/`):
   - `SING_AI_BACKEND=/tmp/singai-test-target2/debug/sing-ai-backend.exe node e2e/run-isolated.mjs`
   - It uses random ports + a fresh temp SQLite; never touches dev 8080/5173 or the real DB.
   - The spec is timing-sensitive (a slow mock + fast turns can exceed the 30s composer wait and cascade). Prefer the deterministic unit/component/integration tests to prove logic; treat a flaky e2e failure as a harness-timing race unless it reproduces deterministically. The runner diagnostics are in `frontend/e2e/run-logs/`.
4. **Foreground test commands that return output directly.** Do not background a test and then poll its log file with `for i in $(seq 1 60); do sleep 6; done`. If a run must be backgrounded, keep its PID, let it write to a file it owns, and check it with short, bounded waits or await its completion notification.
5. **If a test hangs**: investigate the process (`Get-Process`/`Get-NetTCPConnection`/`ps`), the last completed test, the timeout, and cleanup — don't poll indefinitely. After an isolated E2E run, confirm the runner's child processes (isolated `sing-ai-backend.exe` on a non-8080 port, `vite.isolated.*`) actually exited; kill only processes YOU started, never the dev backend on 8080 (and never touch anything on 5173).
6. **Test runners must terminate their own children and clean temp resources.** `e2e/run-isolated.mjs` kills the process tree it spawns, waits for exit, removes its temp DB and generated Vite config, and writes child logs to `frontend/e2e/run-logs/`. On a failed/hung run, its `finally` still cleans up — verify no orphan remains afterward.
7. **Never skip required tests to go faster.** Report honestly any test that could not be completed (e.g. a flaky browser assertion) instead of hiding it.

## Safety invariants (non-negotiable)
- Never modify/read-delete existing `.env` files; never touch the real `backend/data/sing-ai.db` (use temp DBs); never kill/disrupt dev processes on 8080 (backend) or 5173 (frontend).
- Never alter local-first storage / stateless-inference semantics, or account/conversation isolation + trust boundaries.
- No commits (the owner commits); no destructive git commands.
- Do not implement subagents; all agent work goes through the main agent.