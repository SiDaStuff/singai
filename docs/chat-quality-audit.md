# Chat platform quality audit

Audit date: 2026-12-15. Baseline: repository commit `646de6a` plus pre-existing working-tree changes. This report distinguishes verified behavior from items that could not be tested without an authenticated service, a physical device, or additional platform implementation. Findings are grouped by behavior; a group may touch both mirrored clients.

## 1. Executive summary

| Surface | Health score | Evidence behind the score |
| --- | ---: | --- |
| Web | 9.0 / 10 | Three full unit-test passes, three browser passes at phone/tablet/desktop widths, production build, and no console errors or horizontal overflow in the scripted journeys. |
| Desktop | 7.5 / 10 | Windows release executable builds; native File/Edit/Window menus and the workspace client were checked. Signed-in chat, packaged runtime with a live API, tray behavior, and multi-window behavior were not exercised. |
| Android | 7.0 / 10 | An existing audit pass recorded a debug APK install on a Pixel 7 emulator and three live light/dark cycles for both native bars. This pass rebuilt the aarch64-target debug APK but did not reinstall it. The emulator's Gboard floated and reported a zero-height IME inset, so docked-keyboard avoidance remains unverified. Lifecycle restoration, TalkBack, gestures, and physical-device behavior remain unverified. |

Scores describe confidence in the checked surface, not feature completeness against Claude. **19 grouped fixes were verified; an Android docked-keyboard fix is implemented and built but awaits behavioral verification; 6 larger gap groups remain unimplemented or unverified.** No claim is made that every possible defect was found: authenticated provider behavior and several OS-specific paths could not be reached in this environment.

### Codebase and state flow

- `frontend/` is the browser app: React, TypeScript, Vite, Tailwind, and a hash-routed SPA (`frontend/package.json`).
- `workspace/` is a second Vite/React client, not one shared package. It mirrors common UI files and layers in desktop and Android behavior. `workspace/scripts/check-shared-ui.mjs` verifies **86 identical source files** and **12 documented platform adaptations**.
- Desktop and Android use Tauri 2. The Rust shell is in `workspace/src-tauri/`; Android's Kotlin host is generated under `workspace/src-tauri/gen/android/`. Rust commands expose native menu events, file access, and desktop facilities to the workspace client.
- The service is an Axum/SQLite API. The inference endpoint streams responses; the application does not persist local-first chat history on that service. Browser/WebView chat messages and conversations use IndexedDB (`frontend/src/lib/storage/database.ts:12`, `frontend/src/lib/storage/conversations.ts:15`); appearance uses a local `sing-ai-theme` preference and follows `prefers-color-scheme` when set to System (`frontend/src/lib/theme.tsx:16`, `frontend/src/lib/theme.tsx:20`).
- As a result, web, desktop, and Android installations do **not** share conversation history or theme/settings state. Adding cross-device sync would require a server-side storage and privacy design that the current local-first behavior does not provide.

### Baseline comparison

Claude's current web/Desktop “new look” is a gradual beta and includes Recents, pinned chats, Library/archive, and Cmd/Ctrl+K search; availability varies by plan and client. Claude Android is a separate native app and does not get that web/Desktop beta layout. This audit compared those documented behaviors with the checked Sing AI surfaces, not with a signed-in Claude account. [Claude new look](https://support.claude.com/en/articles/18694317-get-started-with-the-new-look-claude) · [Claude Android](https://support.claude.com/en/articles/11869629-use-claude-with-android-apps).

## 2. Bugs and platform issues fixed

1. **Prompt deep links now seed once without overwriting a quick edit.** The URL handoff is consumed in `frontend/src/pages/ChatPageLocal.tsx:407`; the composer keeps a ref to the applied prompt and avoids replaying the first value in a passive effect (`frontend/src/components/Composer.tsx:220`). The same fix is mirrored in `workspace/src/pages/ChatPageLocal.tsx:449` and `workspace/src/components/Composer.tsx:233`.
2. **Send/stop keyboard behavior is explicit and accessible.** Ctrl/Cmd+Enter sends, Shift+Enter adds a line, Escape stops generation, and the controls advertise keyboard shortcuts (`frontend/src/components/Composer.tsx:549`, `frontend/src/components/Composer.tsx:846`).
3. **Offline drafts stay visible and cannot be accidentally sent.** The composer listens for online/offline changes, announces the offline state, preserves the text, and disables sending until reconnect (`frontend/src/components/Composer.tsx:194`, `frontend/src/components/Composer.tsx:344`, `frontend/src/components/Composer.tsx:601`).
4. **Local conversation restoration no longer waits on model/limit metadata.** Conversation history can load while the API metadata calls fail; inaccessible active threads fall back to a new chat, and archiving the active chat does the same (`frontend/src/pages/ChatPageLocal.tsx:375`, `frontend/src/pages/ChatPageLocal.tsx:413`, `frontend/src/pages/ChatPageLocal.tsx:769`).
5. **Streaming and reconnect states retain a single assistant turn.** The streaming client tracks the request target, handles terminal/error events, and exposes reconnect/continue state rather than leaving a stale spinner (`frontend/src/pages/ChatPageLocal.tsx:157`; coverage in `frontend/src/pages/__tests__/ChatPageStreaming.test.tsx` and `frontend/src/pages/__tests__/ChatPageLocal.test.tsx`).
6. **Regenerate targets the matching user turn.** The prompt is found from messages preceding the selected assistant response, preventing duplicate or incorrect prompt replay (`frontend/src/pages/ChatPageLocal.tsx:2110`).
7. **Editing updates the stored conversation and invalidates later context.** Edited text is persisted and later turns are removed from the active context so stale assistant responses do not remain attached (`frontend/src/pages/ChatPageLocal.tsx:2171`, `frontend/src/pages/ChatPageLocal.tsx:2190`).
8. **Long histories are revealed in batches while preserving scroll position.** Older messages are not all mounted at once; “Show earlier messages” expands the visible slice and restores the scroll anchor (`frontend/src/pages/ChatPageLocal.tsx:368`, `frontend/src/pages/ChatPageLocal.tsx:2340`, `frontend/src/pages/ChatPageLocal.tsx:2345`).
9. **Archive now filters the conversation list and supports restore.** The list selects archived or active entries consistently; pin/archive mutations update IndexedDB (`frontend/src/components/Sidebar.tsx:143`, `frontend/src/components/Sidebar.tsx:262`, `frontend/src/lib/storage/conversations.ts:106`, `frontend/src/lib/storage/conversations.ts:114`).
10. **Sidebar search and mobile drawer controls are keyboard reachable.** Ctrl/Cmd+K focuses search, hidden drawer controls do not remain tab stops, controls have accessible names, and touch actions are visible without hover (`frontend/src/components/Sidebar.tsx:81`, `frontend/src/components/Sidebar.tsx:247`, `frontend/src/components/Sidebar.tsx:222`).
11. **Conversation action failures are no longer silently discarded.** Rename, pin, archive, and delete report failure through visible status/toast feedback and recover their busy state (`frontend/src/components/Sidebar.tsx:150`, `frontend/src/components/Sidebar.tsx:333`).
12. **Clipboard rejection is reported.** Copy controls share a guarded hook that changes its live label to “Copy failed” when the clipboard API rejects (`frontend/src/lib/useCopy.ts:3`, `frontend/src/lib/useCopy.ts:19`); copy states are announced in `frontend/src/components/MessageBubble.tsx:280`.
13. **Attachment handling reports limits and supports native drag/drop.** The composer validates file count/size and surfaces errors. The desktop webview receives dropped files through Tauri (`workspace/src/pages/ChatPageLocal.tsx:766`); Web files still use the browser picker/drop/paste paths (`frontend/src/components/Composer.tsx:370`).
14. **Native file reads are bounded and reject symlinks/non-regular files.** Desktop file drop reads are capped at 50 MiB and size-checked before and after the bounded read (`workspace/src-tauri/src/commands.rs:51`, `workspace/src-tauri/src/commands.rs:59`, `workspace/src-tauri/src/commands.rs:64`, `workspace/src-tauri/src/commands.rs:81`).
15. **Desktop menu commands now reach the React client.** File, Edit, and Window menus use native accelerators; menu events dispatch New conversation, Search, and Settings actions (`workspace/src-tauri/src/lib.rs:54`, `workspace/src-tauri/src/lib.rs:113`, `workspace/src-tauri/src/lib.rs:120`; listener: `workspace/src/pages/ChatPageLocal.tsx:747`).
16. **Android bars follow live light/dark changes.** The generator creates night resources and installs a `MainActivity.onConfigurationChanged` handler that updates status/navigation colors, icon contrast, and the decor background behind enforced edge-to-edge bars (`workspace/scripts/sync-android-theme.py:48`, `workspace/scripts/sync-android-theme.py:178`, `workspace/scripts/sync-android-theme.py:229`). It removes the generated `enableEdgeToEdge()` call that reapplied conflicting insets. The final APK passed three live light/dark cycles; both bar backgrounds measured white in light mode and `#0D1117` in dark mode.
17. **Android keyboard inset handling is implemented, but docked-keyboard avoidance remains unverified.** The workspace CSS applies the visible viewport height measured by `workspace/src/lib/safeArea.ts:18` to `html`, `body`, and `#root` (`workspace/src/index.css:63`). The generated host uses `adjustResize` and, on Android 15+, applies the nonzero IME inset to the WebView container (`workspace/scripts/sync-android-theme.py:238`, `workspace/scripts/sync-android-theme.py:260`). This compiles in the final APK. On the Pixel emulator, Gboard opened as a floating keyboard: Android reported it visible with a zero-height inset, so the docked-keyboard path could not be behaviorally verified and is not counted as a closed bug.
18. **Primary mobile touch controls now meet the 48 px target.** Add, send, stop, attachment remove, drawer open/close, and conversation row actions are 48 px below desktop breakpoints and remain compact on large screens (`frontend/src/components/Composer.tsx:747`, `frontend/src/components/Composer.tsx:857`, `frontend/src/components/Sidebar.tsx:222`, `frontend/src/components/Sidebar.tsx:316`, `frontend/src/pages/ChatPageLocal.tsx:2296`; same UI fix in workspace).
19. **Unknown context capacity no longer appears as an error-like “n/a” status.** The indicator is hidden when it cannot provide a percentage or summary state, but still exposes a useful summarized status when older context was compacted (`frontend/src/components/ContextIndicator.tsx`, `workspace/src/components/ContextIndicator.tsx`).

## 3. Claude parity gaps closed

### Agent and tool behavior

- The shared backend prompt now permits tool retries only after a clear pre-execution rejection or an explicitly retryable, safe failure. It forbids replaying writes/actions after timeouts or ambiguous results, avoiding duplicate side effects across web, desktop, and Android (`backend/src/chat/stream.rs`).
- The prompt is shared by persisted and stateless inference. Tool descriptions provide explicit timeout/permission guidance for desktop commands, a separate safety-review tool, and user-approval requirements for external MCP operations (`backend/src/tools/definitions/agent_tools.rs`, `backend/src/tools/definitions/command_review.rs`, `backend/src/tools/definitions/mcp.rs`).
- **Model/provider constraint:** this is not Claude or an Anthropic integration. New accounts default to the configurable `logfare/auto` model, the catalog stores context/output/modality/tool capabilities, and Auto routing filters against estimated context requirements (`backend/src/config/mod.rs:65`, `backend/src/models/mod.rs:21`, `backend/src/auto_router.rs:570`). The current adapter uses OpenAI-compatible Chat Completions or Responses endpoints (`backend/src/providers/logfare.rs:1`). A live provider response was not available for behavioral comparison.

### Web

- Composer now supports reliable prompt handoff, auto-sized text, newline/send shortcuts, visible offline drafts, attachment validation, and clear action states (`frontend/src/components/Composer.tsx`).
- Messages retain Markdown/code rendering, streaming status, copy/retry/edit affordances, and long-history paging (`frontend/src/components/MessageBubble.tsx`, `frontend/src/pages/ChatPageLocal.tsx:2340`).
- Conversation list supports search, pin, rename, archive/unarchive, delete, and keyboard access (`frontend/src/components/Sidebar.tsx:247`, `frontend/src/components/Sidebar.tsx:262`).
- Light/dark/system behavior and phone/tablet/desktop widths are covered in the browser journeys (`frontend/src/lib/theme.tsx:20`, `frontend/e2e/chat-quality.mjs`).

### Desktop

- Native File/Edit/Window menus, New conversation, Search, Settings, standard copy/paste/undo actions, and keyboard accelerators are present (`workspace/src-tauri/src/lib.rs:54`).
- Drag/drop uses a native event and a bounded Rust file-read command (`workspace/src/pages/ChatPageLocal.tsx:766`, `workspace/src-tauri/src/commands.rs:51`).
- OS-driven UI theme behavior is preserved; the static dark native startup color was removed from `workspace/src-tauri/tauri.conf.json` so light mode does not begin with a forced dark window background.

### Android

- OS light/dark is reflected in the WebView and generated native bars. Three live toggle cycles verified both status and navigation bars (`workspace/scripts/sync-android-theme.py:178`, `workspace/src/index.css:107`).
- Composer and primary controls have larger phone/tablet targets. The Android host includes IME-inset resizing, but the available floating Gboard did not emit a nonzero IME inset, so docked-keyboard behavior still needs a device check (`workspace/src/components/Composer.tsx:780`, `workspace/src/pages/ChatPageLocal.tsx:2548`).
- Existing Android Back handling remains in the workspace-specific `workspace/src/lib/androidBack.ts`; Back behavior was inspected in code but not fully exercised with an authenticated conversation.

### Baseline documentation

Claude supports browser file uploads and drag/drop, mobile file/photo/camera selection, and a macOS-only Desktop Quick Entry flow. The current Sing AI clients cover attachments, but do not implement Claude's Quick Entry, voice dictation, or full account library ecosystem. [Claude file uploads](https://support.claude.com/en/articles/8241126-upload-files-to-claude) · [Claude Desktop Quick Entry](https://support.claude.com/en/articles/12626668-use-quick-entry-with-claude-desktop-on-mac).

Android's current edge-to-edge guidance recommends `adjustResize` and applying IME `WindowInsets` to keep content above the keyboard. The native host follows that path for nonzero IME insets; this emulator's floating Gboard supplied none, so the docked case remains open. [Android keyboard insets](https://developer.android.com/develop/ui/views/layout/sw-keyboard) · [Android edge-to-edge](https://developer.android.com/develop/ui/views/layout/edge-to-edge).

## 4. Improvements shipped

- Added the production browser journey in `frontend/e2e/chat-quality.mjs`. It can run against the web dev server or a prebuilt workspace preview and checks all three responsive widths, text/Unicode/code, SSE, attachments, offline behavior, feedback, persistence, archive/pin/rename/delete, layout bounds, touch target dimensions, and console errors.
- Added `frontend/src/lib/useCopy.ts` and its workspace mirror so clipboard behavior and failure feedback are consistent.
- Kept large histories from mounting all messages at once. This lowers the number of live message rows on long chats while allowing the user to reveal older turns.
- Kept syntax highlighting and Markdown in a lazy chunk. The final production builds still report a Markdown chunk around 421 KiB in workspace and 443 KiB in web (about 126 KiB and 133 KiB gzip); it is a known bundle-size limit, not a newly hidden regression.
- Added a source parity guard to the workspace verification path. It reports 86 matching files and 12 documented platform adaptations.

## 5. Cross-platform consistency

- The web and workspace clients are duplicated React/Vite apps. Shared logic is mirrored and verified; desktop/Android capabilities live in workspace-only adapters and Rust/Kotlin host code.
- Conversation history, drafts, attachment blobs, and preferences are local to each browser profile/WebView. They do not synchronize between web and app installs. No cloud history sync was added because the current local-first storage contract has no server conversation store.
- Theme mode names and system-following behavior are mirrored in the two theme providers. Android native system bars now follow the generated light/night resources.
- Shared composer, sidebar, message, and storage behavior is covered in both the web suite and workspace production preview. Native menu, file access, Android bars, and keyboard behavior remain platform-specific.

## 6. Known limitations and deferred items

The six remaining groups are:

1. **Live signed-in inference and account API behavior:** browser tests use stubbed `/api` responses and deterministic SSE. The local API was unavailable in the desktop dev session; it returned connection errors, so authentication, real model streaming, retries against a provider, and billing/limits were not verified.
2. **Android input, accessibility, and lifecycle:** Gboard appeared in floating mode and reported `isVisible=true` with a 0 px IME inset; the docked keyboard's resize/avoidance behavior remains unverified. TalkBack, rotation, task switching, process-death restore, haptics, and background reconnection on a flaky network were not fully tested on a device. An existing signed-in emulator state was present; no existing conversation was opened or modified.
3. **Desktop OS integration breadth:** Windows native menus and a release executable were verified. System tray/notification behavior, multi-window focus, OS accessibility scaling, physical clipboard/paste, and physical file drag/drop were not exercised; no global quick-entry launcher was added.
4. **Cross-device synchronization:** chat history/settings sync is not present. This needs a server-side persistence and privacy decision before implementation.
5. **Broader Claude product features:** Claude Projects/Library/Artifacts, shared chats, sections, voice dictation, and the Claude ecosystem's connector surface are not equivalent product features here. This audit closes the requested chat workflow gaps, not the entire Claude feature set.
6. **iOS app parity:** iOS was referenced as a Claude baseline, but the applicable native project in this workspace is Android; no Sing AI iOS build was available to audit.

Additional quality notes: `npm run lint` exits successfully but reports existing non-blocking warnings (React effect/ref rules and draft object mutation). Workspace builds emit ineffective dynamic-import warnings for `mcpClient.ts` and `storage/messages.ts`; Android Gradle reports legacy/deprecation warnings. A cold Vite development session once exceeded the browser test's 10-second navigation timeout; the production preview passed the final repeated suite.

## 7. Verification log

### Three consecutive client sweeps

Each web and workspace pass ran the complete `frontend/e2e/chat-quality.mjs` journey at **360, 768, and 1280 px**. Each width checked deep-link prompt, accessible sidebar, model/effort and attachment controls, multiline input, offline guard, mocked SSE, long Unicode/Markdown/code, feedback persistence, scroll-to-latest, rename/pin/archive/delete, viewport bounds, and zero page/console errors. Phone/tablet widths additionally asserted 48 px primary touch targets.

| Pass | Web | Workspace client (desktop/Android UI layer) | Outcome |
| --- | --- | --- | --- |
| 1 | 360 / 768 / 1280 px | 360 / 768 / 1280 px production preview | Passed all journeys; no new critical issue. |
| 2 | 360 / 768 / 1280 px | 360 / 768 / 1280 px production preview | Passed all journeys; no new critical issue. |
| 3 | 360 / 768 / 1280 px | 360 / 768 / 1280 px production preview | Passed all journeys; no new critical issue. |

The complete frontend unit suite was also run three consecutive times: **57 test files and 556 tests passed on each run**. An initial run after hiding the unavailable context status caught one stale assertion expecting “context n/a”; the page fixture was given a known context window, and the next three complete runs passed. The workspace production build, frontend production build, E2E script syntax check, and shared-source check passed. `git diff --check` passed before final report generation.

The complete backend suite also passed three consecutive runs (250 library tests, 1 benchmark test, and 93 API tests per run). The system-prompt retry regression is included in that suite. Backend Clippy and the backend executable build passed.

### Platform-specific checks

| Surface | Checks performed | Coverage not implied by these checks |
| --- | --- | --- |
| Web | Production build; three unit-suite passes; three real Edge browser passes at three widths; local persistence/reload and stubbed stream checks. | No live account/provider API or cross-device sync. |
| Desktop | Windows x64 release build passed; native File/Edit/Window menus observed, including Ctrl/Cmd+K search; native file-drop code and path/size guards reviewed. | Menu/drag interactions were observed once; no authenticated chat, tray/notifications, macOS/Linux, or multi-window test. |
| Android | Existing emulator checks recorded three live light/dark cycles for both native bars. This verification rebuilt an aarch64-target debug APK with the Tauri CLI; it was not reinstalled. Composer focus was checked. Floating Gboard reported a visible IME with 0 px bottom inset, so its docked-keyboard path remains unverified. | Emulator was not using a docked IME. No device lifecycle/accessibility/haptic/reconnect suite was possible. |

Backend and Tauri Rust code directly changed in this audit was format-checked. The repository-wide backend `cargo fmt --check` still reports formatting drift in untouched `backend/src/chat/context.rs`, `backend/src/providers/logfare.rs`, `backend/src/providers/traits.rs`, and `backend/src/routes/chat.rs`; those unrelated files were not reformatted.

## 8. Residual risk

- The workspace app can initially show a loading surface while its auth/local stores initialize. A cold dev server was much slower than the production preview; startup time against a packaged app and live API remains a separate measurement.
- File-drop validation covers regular non-symlink files and a 50 MiB cap, but native OS permission dialogs and large real files were not exercised.
- Touch checks measure CSS pixels in a browser viewport. Android density conversion and a range of physical screen sizes need device-level confirmation.
- The Android IME callback was compiled but could not receive a nonzero keyboard inset from the emulator's floating Gboard. Verify composer avoidance with a docked keyboard or physical device before treating that gap as closed.
- Local IndexedDB is per origin/WebView. Clearing browser/app storage clears history, and data recovery between devices is not provided.
- The 421–443 KiB Markdown chunk and existing lint/build warnings remain candidates for later performance cleanup.

