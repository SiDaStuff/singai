# Workspace

A desktop coding environment by Sing Developments — built by **reusing the real
Sing AI web frontend**, not a reimplementation.

Rust + Tauri 2 · React + TypeScript · Vite.

## Architecture: the Sing AI UI, wrapped for desktop

Workspace runs the actual Sing AI frontend source (copied verbatim into
`src/`, structure preserved: `components/`, `pages/`, `lib/`, `lib/storage/`,
`index.css`). The sidebar, chat layout, message bubbles, composer with
attachments, model selector, effort selector, task panel, settings, branding,
colors, typography and animations are the real Sing AI components — unchanged
except for three focused adaptations:

1. **API origin** (`src/lib/api.ts`) — the desktop WebView origin differs from
   the Sing AI backend origin, so requests send cookies with
   `credentials: 'include'`. Point `VITE_API_BASE_URL` at the backend
   (dev: `http://127.0.0.1:8080`).
2. **Composer** (`src/components/Composer.tsx`) — removed a duplicate
   `initialPrompt` interface member that the web build's TypeScript version
   tolerated but the pinned desktop TypeScript does not.
3. **Sidebar** (`src/components/Sidebar.tsx`) — one optional prop
   (`onOpenProject`) adds a "Project files" button; when the prop is absent (the
   web app) the button never renders.

Workspace extensions live in `src/components/WorkspaceExplorer.tsx` (project
folder + file viewer) and `src/lib/workspaceBridge.ts` (the Tauri command
bridge). They open as a modal styled with the existing Sing AI design tokens
and reuse the app's own `SyntaxBlock` for code highlighting — the chat
experience is not replaced by an IDE layout.

The Rust side (`src-tauri/`) is unchanged from the foundation stage and remains
the single filesystem security boundary.

## Running it

```bash
cd workspace
npm install
npm run tauri dev      # dev window with hot reload
npm run tauri build    # installers in src-tauri/target/release/bundle/
```

Set the backend origin before launching (required for sign-in + chat):

```bash
VITE_API_BASE_URL=http://127.0.0.1:8080 npm run tauri dev
```

## Security model

All filesystem access is scoped to the selected project root
(`src-tauri/src/scope.rs`): `..` traversal is refused before access, symlinks
that resolve outside the root are refused, and `.env` files / credential stores
/ key material are never listed or readable. `node_modules`, `target`, `dist`,
`.git` and other build/VCS directories are never traversed; `.gitignore` is
honored. No provider API keys live in the frontend — sign-in uses the same
HttpOnly session cookie as the web app.

## Project intelligence (Stage 2)

With a project open, the assistant gains five read-only tools executed by the
Rust backend through the existing Sing AI tool-calling loop
(`src-tauri/src/tools.rs`, bridged by `src/lib/projectTools.ts`):

| Tool | What it does | Bounds |
|---|---|---|
| `get_project_info` | Languages, frameworks, package manager, manifests, entry points, dependencies | bounded scan, ≤ 20 deps |
| `get_project_structure` | Directory overview | 3 levels, ≤ 400 entries |
| `list_project_files` | One directory listing | ≤ 200 entries |
| `read_project_file` | Text file with line numbers | ≤ 40 KB, ≤ 1,000 lines |
| `search_project_files` | Case-insensitive content search | ≤ 40 matches, files ≤ 512 KB |

Project discovery detects Rust/Cargo, Node/React/Vite/Next, Python (pip/poetry/
pipenv), Go, Java (Gradle/Maven), C#/.NET, and C/C++ — from manifests and file
names, never by reading every file. When a project is open the model receives
its name, root, stack, and entry points as context, and shows investigation
activity (reading files, searching, exploring structure) naturally in the chat.

## MCP servers

Open **Settings → MCP servers** in the desktop app. Edit the JSON array, then
select **Save and connect**. Remove an entry or set `enabled: false` and save to
stop it; **Reconnect saved servers** restarts sessions and refreshes tool schemas.
Saved servers reconnect when the first desktop chat turn initializes MCP.
No project folder is required.

```json
[
  {
    "name": "local",
    "transport": "stdio",
    "command": ["node", "C:\\tools\\mcp-server.js"],
    "env": {},
    "cwd": "C:\\tools",
    "enabled": true,
    "timeout_secs": 30
  },
  {
    "name": "remote",
    "transport": "http",
    "url": "https://example.com/mcp",
    "headers": { "Authorization": "Bearer YOUR_TOKEN" },
    "enabled": false,
    "timeout_secs": 30
  }
]
```

Commands are executable/argument arrays; quotes are not parsed as a shell command.
On Windows, prefer `node.exe` with a server script, or explicitly invoke `cmd.exe`
with `/c` for an npm `.cmd` launcher. Install the server runtime separately.
Only launch trusted servers: stdio processes inherit your account permissions and
are outside Workspace's project filesystem boundary. Configuration, environment
values and HTTP headers are stored in `mcp_servers.json` in Tauri's app config
directory, unencrypted. They are not added to model context or sent to the Sing AI
backend. Server results and schemas used by chat do enter the inference context.

The client supports stdio and Streamable HTTP (JSON and SSE POST responses),
initialization/negotiation for 2024-11-05, 2025-03-26, 2025-06-18 and 2025-11-25,
HTTP session/version headers and session termination, paginated tool discovery,
tool calls, resource and resource-template discovery, resource reads, prompt
listing/retrieval, completion requests, logging level requests and ping. The
settings browser accepts method parameters, including a returned `nextCursor` as
`cursor` for another list page. MCP result objects preserve content blocks,
structured content and `isError`; binary content is returned as data, not
rendered as a new attachment. Protocol compatibility is limited to the versions
listed above; this is not an implementation of every optional MCP capability or
later protocol revisions.

Chat uses `discover_mcp` for server/tool schemas and `mcp_request` for protocol
operations through the normal local tool bridge. Plan mode permits discovery;
other operations require approval in every mode. Ask mode also asks before
sending list/ping requests. Server `readOnlyHint` annotations never grant
permission. Global and per-user backend tool settings still apply. Deploy the
updated backend and migration `0039_workspace_mcp.sql` for chat integration;
the settings browser talks directly to the native client.

Requests have configurable 1–120 second timeouts and 4 MiB frame/response limits.
Connection/protocol/configuration failures are shown in settings, failed sessions
are removed, and owned server processes are stopped on reconnect and normal exit.
On Windows, a private Job Object also terminates descendant processes. Idle stdio
pings and requests arriving in HTTP POST SSE streams receive protocol replies;
unsupported client callbacks receive a method-not-found response. Expired HTTP
sessions are reinitialized, but the original request is never silently replayed.
Retry it explicitly after renewal. Configuration reads, saves, refreshes and
requests are serialized by the native manager. Changes to a server's
tool catalog require reconnecting or a fresh `tools/list` request.

This implementation does not provide OAuth browser authorization/token refresh,
the legacy HTTP+SSE transport, resumable/background GET event streams, resource
subscriptions, sampling, elicitation, roots, or experimental MCP tasks. It does
not advertise those client capabilities. Supply pre-authorized HTTP headers for
servers that require authentication.

Verification from the repository root (PowerShell):

```powershell
node --experimental-vm-modules --test workspace/scripts/test-mcp.mjs
cargo test --manifest-path workspace/src-tauri/Cargo.toml --lib mcp::tests
npm --prefix workspace run build
$env:CARGO_TARGET_DIR = Join-Path $env:TEMP 'singai-mcp-test-target'
cargo test --manifest-path backend/Cargo.toml --lib tools::definitions::mcp::tests
```

The native stdio fixture uses the installed Node runtime. HTTP fixtures use an
in-process server on an ephemeral loopback port and no live services or database.

## Stage limitations

- File panel is a **viewer** (no editing) — this task scoped to reuse +
  folder/file navigation.
- Git changes / diffs, integrated terminal, and coding-agent permissions
  requested in the brief are **not** in this task's scope (explicitly deferred);
  the foundation for them (scoped FS + the reused UI) is in place.
- `.gitignore` supports the common rule subset (no `[a-z]` character classes).
- Project inspection is read-only; file editing/patching are later stages.
