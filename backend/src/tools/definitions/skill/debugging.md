# Diagnosing a failure

- Reduce the symptom to a short reproduction with expected and observed behavior. Record the triggering input, environment, frequency and last known working state. Preserve user data while experimenting.
- Follow the failing value or event across boundaries. Locate the first divergence. Compare one failing case with one passing case and change one variable at a time. For timing problems, collect timestamps and event order without logging private payloads.
- Choose the cheapest check that distinguishes the leading explanations. Fix the cause at the layer that owns it. Keep user-facing errors actionable.
- Replay the original reproduction, add a regression check and try an adjacent unaffected case. Separate a verified fix from a hypothesis that still needs reproduction.
