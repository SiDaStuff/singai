# Sing AI implementation report

**December 25, 2026** · Web, desktop workspace UI and Rust backend · Local changes, ready for review

The **signed-out root URL** now opens a dedicated landing page. **Get started** opens one setup screen. Accepting the defaults takes a guest straight to an empty chat. Existing users can return through **Settings → Assistant → Open setup**.

[Original 56-point comparison](pdf/Sing-AI-vs-Claude.pdf) · [Mobile homepage](screenshots/home390.png) · [Dark appearance](screenshots/home860.png) · [Desktop setup](screenshots/setup1440.png) · [Mobile setup](screenshots/setup390.png)

![Signed-out homepage with the Build example selected](screenshots/home1440.png)

## Getting started

- The homepage offers interactive Build, Write and Plan examples, a guest entry point, sign-in and account creation. The web version also offers the desktop download. Examples are local and require no inference request.
- Setup is available at `#/starting` and `#/onboarding`. It checks the session before enabling submission and uses the current account when present. New email accounts flow through setup to the verification prompt. Existing sessions retain their chats.
- The only setup preferences are an optional assistant name, System, Light or Dark appearance, and personalization. The use-case question and Personality controls are gone. Older account records remain compatible. Their legacy personality values no longer control replies.
- In the isolated test, the previous prompt required a 5.085-credit hold for a short message on a 5-credit account. Ordinary chat now uses a shorter prompt. Desktop command and coding instructions are added when an open project has tools available. A new account received a complete reply at the original rates and balance.

## Replies, titles and memory

**Response style.** The backend asks Sing to lead with the answer, use as few words as accuracy and completeness allow, stay balanced, and adapt tone and detail to the user's cues. It discourages assuming how someone feels. The user's language preference still applies.

**Automatic organization.** New conversations receive an immediate local title. After an eligible successful exchange, the app can request a more specific title and up to two durable preferences or project facts in one background call. The backend enforces Auto Fast, low effort, disabled tools and a 384-token output ceiling. Manual titles take priority. The initial title remains if the job fails, times out, is interrupted or returns unusable data.

**What is sent.** The background call uses up to 2,400 characters of user text and 800 of assistant text, with relevant saved preferences when enabled. It omits raw attachments and tool logs. Filters skip common sensitive patterns and the model is told to avoid sensitive, speculative or third-party facts. These checks cannot guarantee perfect classification. A model call counts toward ordinary credit and usage limits, including guest limits.

**What is stored.** The app stores notes on the device, partitioned by account. Automatic additions stop at 100 notes. Up to 12 relevant or recent notes, limited to 240 characters each, can travel with a later chat request. The backend checks the account, permissions and personalization setting, then marks the notes as historical data in the model context. The current request takes precedence. The backend does not need a new chat or memory database for this flow.

**User control.** Review, edit or delete notes in **Settings → Privacy & data → Saved memories**. Personalization follows the account preference and defaults on for new setup. Switching it off stops automatic memory saving and recall while keeping existing notes on the device. Automatic titles can still run. Manual edits take precedence over pending automatic updates.

## Coverage of the video comparison

The numbers match the [original review](pdf/Sing-AI-vs-Claude.pdf). Items 1–36 cover visible behavior and controls. Items 37–56 describe instructions and checks that guide generated work. The final words and design depend on the selected model.

| Review | Changes in Sing AI |
|---|---|
| 01–04 | Grouped the greeting and composer, added a time-aware greeting, reduced the size of the animated brand mark and gave Send a clear primary treatment. |
| 05–07 | Simplified the sidebar, grouped recent chats and projects, added a searchable file library and reduced the controls competing with typing. Project groups organize local chats without granting folder access. |
| 08–11 | Added meaningful titles in the header and recent list, a compact header with Share, neutral user messages and quieter edit and copy buttons. Share copies visible text or downloads Markdown. It excludes files and raw tool activity and creates no public link. |
| 12–15 | Distinguished assistant prose from controls and code, reduced composer height, grouped model and effort settings and made the accuracy reminder readable. |
| 16–19 | Recognized website requests immediately, named the site when supplied and described how missing details would be marked. Subsequent activity reflects provider and tool events. |
| 20–22 | Kept the request summary visible during initial work, used one continuous clock and showed website creation or revision status while the provider worked. The immediate plan is UI feedback. Live model latency was not benchmarked. |
| 23–26 | Removed the empty send transition, consolidated activity into one indicator and status line, and collapsed detailed steps into an expandable summary. |
| 27–29 | Buffered unfinished Markdown near the streaming edge, reduced layout jumps and made secondary reply actions less visually dominant while keeping them accessible. |
| 30–33 | Opened saved HTML beside the chat, used the site title on its card and panel, tucked away the sidebar and kept preview scrolling independent. Small screens have a dedicated preview view. |
| 34–36 | Kept replies available during review and exposed edit, export, separate preview, expand, close and delete controls. The card and preview indicate that the draft is saved on this device. |
| 37–39 | Asked the model to lead with the saved result, explain it in plain language and identify the actual missing-information markers. |
| 40–42 | Grouped follow-up questions by the missing facts, invited partial answers and directed the user to the visible draft. |
| 43–45 | Added guidance for exact brand spelling, a headline that names the offering and an action with a working destination. Added checks for common brand and navigation errors. |
| 46–49 | Requested subject-specific inline illustrations when assets are absent, recurring visual details, responsive reading order and practical product comparisons. |
| 50–53 | Requested dashed italic fill-ins, owner-supplied stories and clearly labeled sample products. Added warnings for potentially unsupported prices, contact details, history and production claims. |
| 54–56 | Requested practical use cases, relevant customer guidance and concrete ordering or booking instructions, including visible fill-ins where facts are missing. |

### Preview reliability

The recorded **Our Honey** link exposed a separate navigation issue. A fragment in an embedded page could resolve against the app URL, leaving the preview blank. Preview-only links now stay inside the embedded document. The original exported HTML keeps its own links. The preview remains sandboxed, offers a restore action and was tested after reload with the production content security policy.

![Chat and side-by-side Miriams Bees website preview in Edge](screenshots/website.png)

*The website screenshot uses a controlled honey-business example to exercise preview behavior. It is not a live model generation or a claim about the design every model will produce.*

## Verification

| Area | Result |
|---|---|
| Backend | 387 tests passed across the Rust library, quality benchmark and API suites. Formatting, Clippy and binary build completed. After shortening the prompt, all 29 streaming tests passed again and the binary rebuilt. |
| Frontend | The full run passed 634 of 636 tests. Two stale assertions covered the context warning and a resumed task. Both were corrected, and all 37 tests in those two files passed on rerun. The entire suite was not repeated. |
| Builds | Frontend lint and production builds for both web and the workspace UI passed. Shared UI verification found 115 matching files and 12 documented platform adaptations. Some lint, Clippy and bundler warnings remain. |
| Homepage and onboarding | Edge checks passed at 320, 390, 860 and 1440 pixels. Production web and workspace checks passed at 390 and 1440 pixels. Coverage included theme, example switching, blocked submission during session loading, signup, guest entry and reopening setup. |
| Titles and memory | Browser fixtures verified an Auto Fast request, title replacement, persistence after reload, editing, reuse on a later request, deletion and opt-out. The Rust API test verified routing and rejection of a mismatched account. |
| Chat and preview | Browser tests passed at 360, 768 and 1280 pixels for keyboard controls, media, streaming, theme, offline behavior, history, reload and deletion. Website tests covered navigation, expanding, exporting and reopening, including a production build. |
| Isolated application | All 15 checks passed against a temporary Rust server and database, including registration, a complete first response, calculator and local tool calls, account isolation, output recovery, stored image, cancellation and the next response. After the first response, the disposable test database used reduced rates for repeated long responses and advertised image input on its mock chat model. Production rates and model permissions were unchanged. The temporary processes and database were removed. |

## Release notes

The edits are in the local workspace. Ship the backend and clients together so account checks, memory context and background generation are available. No live deployment, paid inference, external Google sign-in or email delivery was performed. The screenshots use controlled browser sessions. Live provider speed, writing quality, memory selection and website design still need a production comparison. Normal formatting also touched the Rust admin route and two tool test files, `file_analysis.rs` and `run_python.rs`.
