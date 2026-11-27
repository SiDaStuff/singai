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

## Stage limitations

- File panel is a **viewer** (no editing) — this task scoped to reuse +
  folder/file navigation.
- Git changes / diffs, integrated terminal, and coding-agent permissions
  requested in the brief are **not** in this task's scope (explicitly deferred);
  the foundation for them (scoped FS + the reused UI) is in place.
- `.gitignore` supports the common rule subset (no `[a-z]` character classes).
- Project inspection is read-only; file editing/patching are later stages.
