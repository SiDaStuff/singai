# Test strategy

Start from a claim someone could disprove. “A cancelled upload never appears in the file list, even after refresh” specifies an action, an expected result and a persistence boundary. Identify the user impact if the claim fails and prioritize cases that could lose data, expose another person’s work or interrupt a frequent task.

## Choose where to observe each behavior

- Use a unit test for a rule with clear inputs and outputs. Try the exact file size limit, one byte above it, zero bytes and an absent size. Derive expected values independently of the implementation under test.
- Use a component test for interaction and presentation. Verify accessible labels, focus, pending state, available actions and the message shown after a failure. Use stable user-facing queries when the interface supports them.
- Use an integration test for contracts between components. Exercise request parsing, permission checks, persistence and cleanup against disposable resources. Read back the saved result through a separate operation so an in-memory response cannot conceal a failed write.
- Reserve end-to-end journeys for behavior that depends on the assembled application. Follow a short path through selection, upload, confirmation and reopening. Keep extensive input combinations in faster tests that can isolate failures.

## Build cases that expose mistakes

Name the starting state, action and observable outcome. Include a typical case, a meaningful boundary, a failure and a successful retry. For stateful features, vary the order of operations. Give fixtures distinct values so a swapped field or incorrect account is visible. Include a nearby record that should stay unchanged. Assert significant side effects, such as the number of saved files, alongside the visible message.

For a cancelled transfer, hold the upload response behind a controllable signal. Start the action and wait for evidence that the request arrived. Assert that progress is shown and cancellation is available. Cancel, then release a late success response. Check the resulting list, refresh and inspect persisted state. If the application defines cancellation as stopping local progress only, use that documented contract to set expectations.

## Make failures reproducible

1. Give each test its own records, temporary directory and network resources. Control clocks and random seeds where behavior depends on them. Keep the seed with any failure report.
2. Wait for observable events with a bounded timeout. Avoid fixed sleeps. Capture useful diagnostics on timeout, including the last completed step and outstanding work, with sensitive content removed.
3. Restore patched dependencies and release processes, timers, listeners and files even on assertion failure. Run suspicious cases alone and in a different order to detect shared state.

## Verify the tests themselves

For a regression, demonstrate that the original behavior fails the new assertion when possible. Check that a simulated dependency returns a realistic shape and can fail like the real one. Run the affected tests and relevant project checks. Report the command, results, skipped cases, simulated boundaries and any unresolved intermittent failures. A retry that passes still leaves the first failure to explain.
