# Diagnosing a failure

Turn the symptom into a repeatable observation. “Save is broken” might mean the button never enables, the request fails, the screen shows stale data or the change disappears after reopening. Ask what the user saw at the first unexpected step. Use logs, code and available fixtures to narrow the question before asking for more information.

## Preserve the evidence

- Record the smallest triggering input, expected result, actual result, build, environment and frequency. Include the last known good case and changes to dependencies, configuration, data shape or timing around the first failure.
- Reproduce in an isolated environment with disposable data. Keep the original error, stack trace and relevant event order. Redact credentials, personal content and unrelated records. Avoid clearing state or reinstalling packages before checking what the broken state can reveal.
- For a crash, read the chain of causes and locate the first relevant application frame. For a hang, find the last completed operation and identify what each pending operation needs before it can advance. Separate time waiting in a queue from time spent doing work.

## Find where the behavior first diverges

Trace one failing case alongside one passing case. Compare values entering and leaving each layer. Start near the middle of a long path to eliminate several explanations at once. If the response already contains the wrong value, follow its producer. If the response is correct, inspect parsing, state updates and rendering.

For example, a renamed folder briefly shows its old name again. A failed write and a delayed refresh could both explain the screen. Record request identifiers, start and finish times, returned revisions and the revision applied to the view. Read the saved value independently after the write. If the write persisted and an older response replaced it in the view, force the same response order in a test before changing the state logic.

## Test an explanation

1. Write down what each plausible cause predicts. Choose one cheap observation that separates the leading candidates.
2. Vary one condition at a time. Reduce a large fixture while retaining the failure. For intermittent issues, control the clock, random seed or completion order. Count failures over a stated number of attempts. Extra logging can change timing.
3. Fix the rule at the point that owns it. An unconditional retry can duplicate a write, and a longer delay can conceal a race. If the immediate priority is recovery, identify a reversible mitigation and keep the underlying diagnosis open.

## Demonstrate recovery

Replay the original sequence, the closest passing case and a recovery path after failure. Add a regression test that distinguishes the old and corrected behavior. For a slowdown, compare the same workload and conditions across multiple runs. Remove temporary instrumentation or keep only useful, privacy-conscious diagnostics. Report what was reproduced, which evidence supports the cause, what changed and which conditions remain untested. If reproduction failed, give the strongest remaining hypothesis and the observation that would resolve it.
