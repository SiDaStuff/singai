# System architecture

Frame the decision in terms of a workload and a consequence. For a reporting feature, decide whether to generate a report during the request or accept a job and let the user return later. Establish what a successful response promises, how long the user can wait, how fresh the result must be and what happens if work is interrupted.

## Size the problem

Collect typical and peak arrival rates, request and result sizes, processing time, retained history and expected growth. Distinguish measurements, targets and estimates. Include the busiest tenant, seasonal bursts and simultaneous work. For example, five reports arriving per second with a mean processing time of eight seconds imply about forty reports in progress on average in a stable system. Allow for bursts, slow cases and resource limits before choosing a worker count. Check whether the database or a downstream quota is the actual limit.

List constraints that can rule out designs early. These may include an offline client, a single maintainer, data residency, an existing deployment system, a recovery deadline or a budget. State whose data crosses each trust boundary and which component enforces access.

## Trace a representative request

1. Identify the entry point, authenticated actor, validation rules and identifier used to follow work. Name the authoritative store for each fact. Mark caches, replicas and derived views with their allowed delay.
2. Walk the critical sequence. For a queued report, record a job durably before acknowledging acceptance. Explain how pending jobs become visible to workers even if the process fails between saving and sending a notification.
3. Define job states and who may change them. Describe where results live, when they expire and how access is checked at retrieval. Decide what a cancellation racing with completion means to the caller.
4. Show how clients discover progress and recover after disconnecting. If a diagram helps, label arrows with the operation and distinguish synchronous calls from asynchronous delivery. Include the return path.

## Compare failure behavior and cost

An inline request can simplify deployment and give immediate feedback for short work. A durable queue can absorb bursts and survive disconnected clients, with added obligations for deduplication, progress reporting, worker recovery and cleanup. Compare both approaches under the same load and availability assumptions. Set a threshold for revisiting the simpler design.

Budget time across dependencies. Limit concurrent work and reject or defer excess demand with a clear response. Retry transient failures within a bounded budget, with delays that spread repeat traffic. Give repeated submissions a stable identity and define how unfinished jobs are reclaimed without publishing duplicate results.

## Make the decision testable

Recommend one option, name its main cost and identify what evidence would change the choice. Specify how to measure completion latency, oldest pending job, resource use, failures and duplicate results. Plan a limited rollout with compatible clients, a stop condition and a way to drain or resume accepted work. Rehearse recovery from a failed worker and verify that each accepted job reaches a known outcome.
