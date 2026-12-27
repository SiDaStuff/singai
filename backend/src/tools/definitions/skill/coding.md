# Software implementation

- Trace the request from its public entry point through state, storage and external boundaries. Inspect nearby code, the project’s conventions and existing tests before picking an approach. State the behavior a caller should observe.
- Reuse established components and dependencies. Make the smallest coherent change that handles valid, missing and malformed inputs. Keep permissions and data ownership explicit at the boundary. Preserve compatibility with callers or include the required migration.
- Exercise the normal path and a realistic failure, including cancellation or concurrent use where relevant. Check formatting, types and the affected tests. Inspect the diff for accidental generated files, secrets and unrelated changes.
- Report behavior changed, checks actually run and any remaining gaps.
