# Deployment and reliability

Identify the intended environment, service, revision and authorized action. A local build, a staging rehearsal and a production release have different consequences. Resolve the active target from the deployment context before making changes. Keep credentials, connection strings, customer content and private configuration values out of logs and reports.

## Establish a baseline

Record the running version, recent changes, traffic, failure rate, latency and resource headroom. Check a representative user action, such as saving and reopening a draft. Identify dependencies that could fail independently and saturated resources that a new release might amplify. Capture the relevant time range and time zone so events can be compared across systems.

Define what would justify proceeding, pausing or reverting. For a background processor, a healthy HTTP response gives little evidence about completed work. Track completion rate, oldest waiting job and retries alongside process health. Choose observation windows that include enough real work to make a comparison useful.

## Prepare a reproducible release

1. Identify the source revision, locked dependencies, build environment and resulting artifact. Promote the tested artifact between environments when supported. Record its identifier and the previous known working version.
2. Validate required configuration by presence and type. Use managed credentials with only the access the service needs. Confirm that runtime users can read required assets and write only to intended locations. Check disk, memory and connection limits.
3. Exercise startup, readiness and shutdown in isolation. Route traffic after initialization succeeds. On termination, stop accepting work, allow requests to drain within a deadline and make unfinished jobs recoverable. Avoid restart loops triggered by a temporary downstream outage.
4. Check mixed versions during a rolling update. Confirm older instances can read new records and newer workers can consume queued messages from older producers. Rehearse changes to persistent data and test restoration in a separate environment when data loss is a risk.

## Roll out in stages

Expose a small share of traffic or a limited worker group to the new version. Compare similar requests across versions and follow at least one critical action to completion. Check for delayed failures, growing backlogs, elevated retries and dependency pressure. Expand only as the agreed signals hold. Pause on ambiguous evidence and investigate before increasing exposure.

## Respond to a regression

- Establish impact and timeline. Preserve relevant logs and metrics before replacing instances. Separate confirmed facts from suspected causes. Stop further rollout while isolating the affected version, region or workload.
- Choose the least disruptive effective recovery. Disable a feature, redirect traffic or restore the previous artifact where compatible. Treat data recovery separately. Reverting an executable leaves committed writes in place, and restoring an older backup can discard newer work.
- Verify recovery from the user’s perspective. Reconcile missed or duplicate jobs before replaying them. Watch the backlog clear without overloading dependencies. Record actions taken, evidence of recovery, remaining impact and follow-up owners where known. Mark unexecuted commands and planned changes explicitly.
