# Sing AI chat update

**Implemented locally for the web app, Workspace interface and Rust backend.** The new chat flow shows the current activity, groups finished operations as the model moves on and leaves the answer and its files visible. The production builds passed. No live accounts, balances or production services were changed.

[Copilot reference frames](copilot-activity-keyframes.png) · [Expanded history in dark mode](screenshots/activity/activity-history.png) · [Agent inspector](screenshots/activity/activity-agent.png) · [Mobile progress](screenshots/activity/activity-mobile.png)

![Sing AI showing a public summary, two searches, a nine-line file in progress and the final compact reply](Sing-AI-activity.png)

The screenshots use a controlled test conversation in Edge. The example prompts, answers, counts and timings come from local test events.

## How the chat now behaves

| Moment | What the user sees |
| --- | --- |
| A message is sent | A single shimmering **Thinking** label appears immediately. Chat generation uses text for loading and honors reduced motion. The old waiting message and canned website introductions are gone. |
| A public summary arrives | The newest summary opens automatically by default. It folds to a short topic when the phase ends. If the provider supplies no public summary, the label stays content-free. |
| The model uses tools | Commentary stays in the order the model wrote it. Compact icons, paths, search terms, elapsed time and expandable results share one timeline. Related calls group at a phase change, or after four consecutive completed calls. Failed and stopped work remains distinct. |
| The model drafts a file | The file name and line count update as the arguments arrive. The browser test verified 8 lines changing to 9 before the file was saved. Counts measure streamed content. Providers that send one complete call cannot supply intermediate line counts. |
| A delegated task runs | A compact row shows its assignment, public model label, status and available operation. Open the task to inspect its feed or result. Closing and reopening the saved result also works after reload. |
| The answer finishes | Activity folds into an expandable summary such as **Completed 5 steps in 2s**. The answer and artifacts stay outside it. Manually opened details stay open through regrouping. Stopped turns keep their partial answer once, including after refresh. |
| The user scrolls up | New text and folded sections respect the reading position. **Jump to latest** resumes following the reply. |

**Settings** includes live thinking summaries, reduced motion, queueing and optional generation speed. Speed starts off and uses the last completed provider pass, including startup time. It appears only when measured. Existing saved choices take priority over new defaults. The updated API separates public summaries from private reasoning. The app ignores text from legacy thinking events and old aggregate thinking fields.

## Parallel replies and files

- Registered accounts default to three simultaneous replies and guests to one. A one-time upgrade covers eligible accounts on the previous default. Operator configuration and recorded administrator overrides are respected. Each conversation keeps its draft, stream, tool routing and stop control. A background chat can finish without opening its preview over the current conversation.
- With the default keyboard settings, **Enter** queues a follow-up. **Ctrl+Enter** or **Cmd+Enter** steers by stopping the current reply, saving its partial text and putting the new instruction first. **Stop** or an error pauses queued work. Remove individual messages or choose **Resume queue**. Unsent items live in memory and clear on a reload.
- Workspace opens from the sidebar. Library remembers the selected account’s sorting preference for recent or oldest updates, name in either direction, file type or conversation. Conversation forks copy associated media into the new chat and preserve it after reload.
- Files share inline cards, more spacing, automatic opening, preview and export. HTML, Markdown, source text and supported media get appropriate viewers. JavaScript uses a sandbox. Unsupported binary formats show file details and an export option.

[Queue on desktop](screenshots/chat-update/queue.png) · [Queue on mobile](screenshots/chat-update/queue-mobile.png) · [Library](screenshots/chat-update/library.png) · [Workspace](screenshots/chat-update/workspace.png) · [Markdown](screenshots/chat-update/markdown.png) · [Website](screenshots/chat-update/website.png)

## Performance, personalization and account protection

- The UI batches incoming updates and local writes, reuses finished Markdown blocks, defers offscreen rendering and loads stored images near the viewport. Very large unbroken text can display as plain text to avoid a long formatting stall.
- The backend instructs the model to use the selected language for normal replies and summaries, while preserving requested translations, quotes, identifiers and code. This strengthens English preference handling. An individual model can still disregard a prompt.
- The fast organizer can title chats and, when personalization is on, save durable preferences supported by the user’s message. Memory checks reject temporary project summaries such as the Neura website example. Existing user notes were left intact. Relevant memories are passed to the backend for future prompts.
- **Why an image could show 268,351 tokens** — encoded image data could enter a later model request as text. The backend extracts the image separately and strips inline image payloads from tool results before reuse. The historical request was unavailable for verification, so the exact figure remains unconfirmed. Historical usage and balances were left unchanged.
- Account creation, guest access, login, verification, recovery and Google sign-in initiation now have rate limits. Password hashing work is bounded. These controls operate per server process. On a multi-instance deployment, shared limits belong at the gateway too. Only explicitly trusted proxies may provide a client IP.

## Verification

| Check | Result |
| --- | --- |
| Rust suite | 408 passed, including 293 unit tests, 114 API tests and one mock benchmark. After the public-summary event update, 15 targeted checks passed again. |
| Frontend suite | 680 passed across 69 files. After adding a regression case and finishing the UI, 210 focused tests passed across 11 files. The focused count overlaps the full run. |
| Isolated Edge and Rust application | 18 passed, zero failures, with a fresh temporary database. The run also checked that closed requests released credit holds. No isolated server was left running. |
| Production browser fixtures | Passed automatic folding, manual disclosure, agent inspection, summary privacy, stopped replies, scrolling, file progress, parallel chat, queueing, steering, media forks, preview, navigation, export and reload. |
| Layout and accessibility | Signed-out home and setup passed at 390 and 1,440 pixels on both built interfaces. Chat checks passed at 360, 768 and 1,280 pixels, including dark mode, offline handling and keyboard controls. |
| Large-text fixture | In one local production run, a 120,000-character input reached two animation frames in 24 ms. The last of 1,800 streamed paragraphs appeared in the DOM in 317 ms for 150,090 characters. All 1,800 formatted spans rendered. These measurements exclude model latency and depend on the machine. |
| Build and static checks | Both interfaces passed lint and production builds. Rust formatting, Clippy and backend build passed. Shared UI check found 123 identical files and 12 documented adaptations. Git whitespace check passed. Nonblocking warnings remain in React lint, Rust Clippy and bundler import analysis. |

## Release notes

Deploy the backend and both interfaces together for full progress reporting. Review the concurrency setting and trusted proxy list for the deployment. Browser and backend tests used isolated data and simulated providers. The native Tauri app, paid providers, third-party sign-in and production traffic were outside this verification. No code was committed or deployed.

## Earlier changes included in the project

The signed-out homepage and accessible onboarding were simplified. The use-case and personality questions were removed. System typography is used for the interface and code. Weekly chat credits have a rolling five-hour limit. Generation and editing draw from a separate image balance of ten operations a week by default.

[Homepage](screenshots/chat-update/home1440.png) · [Mobile setup](screenshots/chat-update/setup390.png) · [Credits and usage](screenshots/chat-update/credits1440.png) · [Credit details](Sing-AI-credit-update.md) · [Earlier implementation report](Sing-AI-implementation-report.md) · [Original Claude comparison](pdf/Sing-AI-vs-Claude.pdf)
