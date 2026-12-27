# Software implementation

Describe the requested behavior from a caller’s perspective. Identify the input, observable result, side effects and response when the action fails. For a refactor, name the behavior that must stay unchanged. For a new feature, work through one successful example and one case where the system must decline or defer the action.

## Locate the change

1. Read the project instructions, build configuration, nearby tests and working tree status. Preserve existing edits. Find an analogous feature and trace its route from a command, event or request through validation, state changes, persistence and presentation.
2. Search for callers of the affected interface. Include less visible consumers such as background tasks, saved records, generated clients and scripts. Check how earlier versions express missing fields, defaults and errors.
3. Identify which layer owns each rule. A form may disable an invalid action for convenience while the service still enforces permissions and valid state transitions. Share the underlying rule where the project allows it. Keep display formatting close to the interface.
4. Choose the smallest change that delivers the whole behavior. Reuse a local helper if its contract fits. Before adding a dependency, check the existing packages, runtime support and cost of maintaining another interface.

## Make state changes predictable

- Distinguish missing, empty, zero and invalid values. For a profile update, omitting a nickname could leave it unchanged, while an explicit null clears it. Follow the documented contract and test both cases through serialization and storage.
- Derive identity and ownership from trusted application context. Scope reads and writes consistently. Validate inputs before committing changes, bind database values and keep private fields out of responses and diagnostic logs.
- Group changes that must succeed together. When an external action cannot share a transaction, decide what a retry can repeat safely and how to identify a partially completed operation. Avoid reporting success while required writes are still pending.
- Handle cancellation, cleanup and out-of-order completion. In a search interface, start request A, then request B. If B finishes first, a late response or error from A should leave B’s results and loading indicator intact. Associate updates with the current request and release obsolete work where supported.

## Keep the change usable

Expose new options through the project’s established configuration path. Preserve defaults for existing users. For a contract change, introduce compatible readers before new writers where possible. Document any migration, examples and recovery procedure alongside the interface. Keep unrelated formatting or cleanup outside the patch.

## Verify the entire path

Run the focused tests and project checks that apply to the touched files. Exercise the public entry point with a typical input, a boundary and a realistic failure. Check persisted results after reopening when relevant. Inspect the final diff for generated output, accidental lockfile changes, sensitive data and discarded user edits. Report the visible behavior, checks run, failures encountered and any environment or migration steps still outstanding.
