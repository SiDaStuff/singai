# Agent quality benchmark

The benchmark is a developer-only integration suite. It uses an isolated in-memory
SQLite database and the deterministic mock provider by default.

Run from `backend/`:

```powershell
$env:CARGO_TARGET_DIR='C:\tmp\singai-test-target2'
cargo test --test agent_quality_benchmark -- --nocapture
```

The report is written to `backend/target/agent-quality-benchmark.md` and also printed
to the test output.

The strengthened suite distinguishes deterministic proof from live measurements:

- Research proves retrieved evidence is present and used in the mock answer.
- Subagents prove independent terminals and preserved outputs.
- Task plans prove dependency-ordered execution and completion/evidence states.
- Ultra proves verification/review stages and exactly one final answer.
- Long-output checks stream more than 10,000 characters across truncation and continuation.
- Failure cases prove provider, tool, and subagent errors are not falsely reported as success.

Live mode does not claim mock sentinel outcomes. It reports that provider-specific
retrieval grounding, subagent quality, plan accuracy, Ultra verification, continuation,
and failure honesty still require live-provider observation.

## Live-provider mode

Live mode is opt-in and must be explicitly enabled:

```powershell
$env:SING_AI_LIVE_BENCHMARK='1'
$env:CARGO_TARGET_DIR='C:\tmp\singai-test-target2'
cargo test --test agent_quality_benchmark -- --nocapture
Remove-Item Env:SING_AI_LIVE_BENCHMARK
```

Live mode uses the application's currently configured and authorized providers.
It uses an in-memory database and does not print credentials or provider secrets.
It may consume provider credits and is therefore not run by default.
