# Sing AI final implementation report

The web app, desktop workspace UI and Rust backend now support weekly chat credits, a rolling five-hour limit and a separate weekly image balance. The changes are local. No production account or live balance was changed.

[Original 56-point video comparison](pdf/Sing-AI-vs-Claude.pdf) · [Changes mapped to the comparison](Sing-AI-implementation-report.md) · [Mobile credit view](screenshots/credits390.png)

## What users see

Open **Settings → Credits & usage** to see how many chat credits are available now, when the next credits return, weekly usage and the separate image balance. The panel refreshes when a charge leaves the five-hour window, a grant expires or an image job is pending. The refresh button requests an immediate update. Times appear in the device’s local time zone.

![Credits and usage on desktop with separate weekly, five-hour and image meters](screenshots/credits1440.png)

In this example, 73.5 chat credits remain for the week. The rolling limit makes 12.5 available now. The same account can still generate or edit seven images. These screenshots use sample balances.

## Credit rules and defaults

| Balance | Behavior |
|---|---|
| Weekly chat | The previous configured monthly quantity becomes the weekly quantity. An account receives it once per week on first use. The week starts Monday at 00:00 UTC. Unused weekly credits expire at the next reset. A previously unconfigured plan retains zero recurring chat credits until an admin sets a default or override. |
| Rolling five hours | Each settled charge counts for five hours. Pending requests reduce availability immediately. The automatic limit is 20% of the weekly amount, with a five-credit minimum capped at the weekly amount. A 100-credit plan allows 20 in five hours and a three-credit plan allows three. Admins can choose a fixed limit. |
| Images | Signed-in accounts start with **10 outputs per week**. Generation, edits and variations draw from the same image balance. Each returned output uses one credit. A request for four images that returns two uses two. Failed jobs release their holds. Uploading an image for analysis uses no image credits. |

A chat request can spend only the smaller of its available funds and its remaining five-hour allowance. The image output itself uses the image balance. The model calls that interpret a request, compose a response or organize a conversation still use ordinary chat credits. Tool and model access requirements still apply. Unlimited chat accounts retain a separate image limit. Guests keep the five-credit one-time trial without recurring grants or image generation. Accounts funded only by manual grants have no automatic five-hour cap unless an admin sets a fixed one. The search provider’s separate monthly service budget is unchanged.

## Administration and migration

**Admin → Usage** provides global defaults, per-account overrides, weekly grants, current balances, usage, rates and ledger history. A blank override inherits the default. Zero weekly images disables generation and editing. Zero for the five-hour setting selects automatic sizing. Weekly chat changes apply to the next issuance. Image and five-hour limit changes take effect immediately. Both clients send whole image counts and support decimal chat credits.

[Migration 0045](../database/migrations/0045_weekly_credits.sql) preserves existing ledger entries, grants, opt-outs and account settings. A prior monthly grant remains valid until its original expiry and appears as a previous allowance. If a monthly grant is still in force, the migration marks the current week issued to avoid paying twice. The next weekly grant arrives on first use after the Monday reset. The new image ledger stores counts, operation and timing information, without prompts or image data.

An isolated browser run exposed a race between pressing **Stop** and sending the next message. The backend now briefly rechecks a busy slot before it starts a new request. A disconnect releases only the unfinished holds for that turn. Completed charges and other turns stay intact. A five-hour fallback recovers abandoned chat holds after a process failure. Image holds expire after ten minutes if automatic cleanup cannot run.

## Design, onboarding and replies

- [Signed-out homepage](screenshots/home1440.png) and [mobile view](screenshots/home390.png) use system typography and interactive Build, Write and Plan examples. The greeting, setup and assistant text use the device’s sans-serif font, and code uses the system monospace font. The project review found no bundled Claude font asset. The earlier serif styling used local font fallbacks.
- **Get started** opens [setup](screenshots/setup390.png). Existing users can reopen it through **Settings → Assistant → Open setup**. The use-case and personality questions are removed. The assistant name, appearance and personalization controls remain.
- The backend asks for concise, balanced answers that adapt to the user’s tone. Auto Fast can name a chat and save useful preferences after an eligible exchange. Manual names take priority. Memories stay on the device by account. Relevant memories are sent with later requests as context while personalization is enabled. **Settings → Privacy & data → Saved memories** supports editing and deletion.
- The [website workflow](screenshots/website.png) keeps the conversation beside an editable, exportable preview. The earlier report covers all 56 observations from the recordings. The screenshots demonstrate controlled browser examples. Live model quality and latency vary.

## Verification

| Check | Outcome |
|---|---|
| Web tests | All 643 tests passed across 66 files, including seven credit interface tests. |
| Rust tests | All 398 tests passed in the full run. After the cancellation fix, 63 focused library tests and 18 API tests passed, including a new delayed-disconnect regression test. The focused counts overlap the full suite. |
| Migration | All 45 migrations ran against disposable databases. The upgrade check covered 11 legacy account cases and 29,200 timestamps around UTC week boundaries. |
| Image accounting | Mock provider and wallet checks covered successful generation, editing, variations, partial results, failures, cancellation, disabled limits, expired holds and concurrent requests for the last credit. |
| Builds and static checks | Web and desktop UI production builds passed. Shared UI verification matched 115 files with 12 documented platform differences. Both UI linters, Rust formatting, Clippy, the backend binary build and whitespace checks passed. Non-blocking lint, test console and bundler warnings remain. |
| Browser checks | Edge verified signed-out entry and setup at 320, 390, 860 and 1440 pixels, credit balances and refresh at 390 and 1440, and chat at 360, 768 and 1280. Both production UI bundles passed desktop and mobile entry checks. Website preview, navigation, export and reload passed with production response headers. The chat fixture now exercises both personalization settings. |
