# Usability principles implementation

Implemented for the web frontend and desktop Workspace, December 15, 2026.

| Audit item | Result |
| --- | --- |
| 1. Immediate acknowledgment and streaming | Submitting immediately echoes the question while local data is being prepared. The live text segment has a cursor that respects typing and reduced-motion preferences. Inference still waits for local persistence. |
| 2. Contextual suggestions | Empty-state prompts reflect account use case and the open desktop project. Attachment suggestions match documents, images, audio, or code. Selecting a suggestion fills the editable composer. |
| 3. Session continuity | A dismissible topic bar identifies the restored conversation and its remaining tasks. |
| 4. Real progress | Task counts, current work, and an accessible progress bar remain visible across Workspace tabs and when the panel is collapsed. |
| 5. Staged answers | Natural text streaming and interleaved tool stages remain immediate. Files appear as tools create them. Scripted onboarding previews now appear without simulated thinking delays. |
| 6. Re-entry | New chats include a resume shortcut. A separate account-scoped last-visited pointer survives starting a new chat. First-time users can start with defaults without completing personalization. |
| 7. Recovery | Editing and regeneration atomically save the previous transcript. Previous replies can restore it and also preserve the current transcript. Deleted chats move to persistent Trash with immediate Undo and later Restore. |
| 8. Calm and focus | Focus view hides completed activity while retaining errors and live work. Workspace can start compact and is height-limited on small screens. Settings retain readable contrast and reduced motion. |
| 9. Completion feedback | A brief accessible checkmark confirms a successfully saved response and files updated during that turn. Failed, interrupted, and empty turns do not receive a success notice. |
| 10. Return suggestions | Actual unfinished plans can be suggested on return after at least 30 minutes away. Suggestions appear at most once per local calendar day during 07:00–11:00, 12:00–14:00, or 18:00–22:00. They can be dismissed or disabled in Chat settings. |

## Recovery and privacy

Transcript restoration changes messages only. It does not rerun tools or undo file changes and other completed actions. Saved versions stay partitioned by account and conversation, are included in local exports, and are removed by explicit local-data clearing. Trash retains the conversation, media, documents, and tasks until restored or local data is explicitly cleared. The local schema upgrades from version 5 to version 6 to add transcript versions.

Return suggestions use local storage and existing local task records. They do not request notification permission, send external reminders, infer personal availability, or start work automatically.

## Validation

Follow-up verification: 99 targeted frontend tests passed, then 14 signup/recovery tests and 10 auth-route/component tests passed. Guest credit exhaustion and five Google API tests passed. The Workspace production build and shared UI consistency check passed. The full suites, native packaging, and browser E2E were not run during this follow-up.

## Signup recovery and browser diagnostics

Email/Google signup displays the provider's reason in a recovery card, offers a direct sign-in action when a matching account already exists, and requires recorded terms/privacy consent before either signup request. Guest sessions receive five one-time credits and do not regain a monthly balance when chat, limits, or account initialization runs.

The CSP allows the exact inline script hash included in the reported browser violation. The deployed host may add its own response headers; if it sends a second, stricter CSP, update that policy there as well. The reported Permissions-Policy ad-feature and WebMCP warnings do not appear in this repository's policy or app source, and the blocked analytics beacon is browser/client-side; verify those at the host and browser-extension layer.

Guest retention: stable guest IDs track sessions, credits, and usage while the trial is active. The backend runs cleanup at startup (the scheduler's first tick) and hourly, deleting unclaimed guest identities older than 30 days with no unexpired session. Foreign-key cascades remove their sessions, grants, and limits. Converted accounts are excluded. Browser-owned local chat data is not deleted by server maintenance. Cleanup counts and failures are logged without guest identifiers.
