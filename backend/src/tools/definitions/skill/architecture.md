# System architecture

- Establish the workload, scale, latency and durability targets, trust boundaries and operational constraints. Flag estimates. Identify the simplest design that meets those constraints and compare it with one realistic alternative.
- Trace a representative request end to end. Name the owner of each data set, the interface contract, consistency expectations and how clients handle partial results. Sketch the critical sequence when order matters.
- Explore slow dependencies, retries, duplicate deliveries, deployment skew and data loss. Define timeouts, backpressure, idempotency and recovery at the appropriate boundaries.
- Specify observability, a reversible rollout and the conditions that would justify extra complexity. Make the recommendation and its main tradeoff clear.
