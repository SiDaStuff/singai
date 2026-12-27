# Test strategy

- Translate each acceptance criterion into an observable result and choose the lowest test level that can actually observe it. Cover critical boundaries with an integration test and keep browser journeys focused on user-visible behavior.
- Include one ordinary case, a boundary, a meaningful failure and recovery. For asynchronous flows, gate events with controllable signals. Assert intermediate state before releasing completion. Prefer a fake clock and deterministic fixtures to fixed sleeps.
- Scope resources to each test, isolate accounts and storage, use temporary files and release processes, listeners and timers on failure.
- Confirm the test would fail for the original defect. Report the command, pass or failure count, and which external interactions were simulated.
