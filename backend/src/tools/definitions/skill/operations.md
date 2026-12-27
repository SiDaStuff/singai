# Deployment and reliability

- Inventory the runtime, build artifacts, environment requirements and dependencies without displaying secrets. Identify the release target and the health signals that define a successful rollout. Distinguish local, staging and production scope.
- Pin reproducible builds, keep credentials in managed configuration, grant minimal access and define startup, readiness and shutdown behavior. Check compatibility between old and new instances during deployment.
- Roll out in a small reversible step. Monitor request failures, latency, saturation and business-critical actions alongside a baseline. Define a stop condition and a tested rollback path, including how to recover persisted data.
- Record commands actually executed, observed evidence and remaining work. Mark proposed changes clearly when no deployment occurred.
