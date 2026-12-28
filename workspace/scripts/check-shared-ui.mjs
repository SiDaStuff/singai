import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const web = join(root, 'frontend/src')
const workspace = join(root, 'workspace/src')
const text = (path) => readFileSync(path, 'utf8').replace(/^\u{FEFF}/u, '').replace(/\r\n/g, '\n').trimEnd()

// Only these files may contain platform-specific changes. Shared fixes within
// them still need to be mirrored; the reasons make that review explicit.
const adaptations = new Map(Object.entries({
  'App.tsx': 'The app download route is website-only.',
  'main.tsx': 'Workspace installs native external-link and Android inset handlers.',
  'components/ActivityTimeline.tsx': 'Workspace adds native edit diff/keep/revert controls.',
  'components/Composer.tsx': 'Workspace adds project folders and agent permission modes.',
  'components/LocalStoragePane.tsx': 'Workspace exports backups through the native save dialog.',
  'components/SettingsModal.tsx': 'Workspace adds native MCP server settings.',
  'components/Sidebar.tsx': 'Workspace adds the project explorer entry point.',
  'lib/storage/conversations.ts': 'Workspace persists a per-chat project folder.',
  'pages/ChatPageLocal.tsx': 'Workspace adds project/command/MCP bridges, edit review, updates, Android Back, and native saves.',
  'pages/HomePage.tsx': 'The website advertises downloading the already-installed app.',
  'pages/ChatPage.tsx': 'The legacy workspace chat opens native MCP settings.',
}))
const workspaceOnly = new Set([
  'components/EditReviewBar.tsx', 'components/McpSettings.tsx',
  'components/UpdateBanner.tsx', 'components/WorkspaceExplorer.tsx',
  'lib/agentMode.ts', 'lib/agentTools.ts', 'lib/androidBack.ts',
  'lib/editReview.ts', 'lib/externalLinks.ts', 'lib/mcpClient.ts',
  'lib/mcpTools.ts', 'lib/projectScope.ts', 'lib/projectTools.ts', 'lib/safeArea.ts',
  'lib/updateCheck.ts', 'lib/workspaceBridge.ts',
])
const webOnly = new Set(['pages/DownloadPage.tsx'])

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__' || entry.name === 'test') return []
    const path = join(dir, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : [path]
  })
}
const inventory = (dir) => new Set(sourceFiles(dir).map((path) => relative(dir, path).replaceAll('\\', '/')))
const webFiles = inventory(web)
const workspaceFiles = inventory(workspace)
const failures = []
for (const path of ['public/sandbox/index.html', 'public/sandbox/media.html', 'public/sandbox-popup.js']) {
  if (text(join(root, 'frontend', path)) !== text(join(root, 'workspace', path))) failures.push(path)
}
let identical = 0
for (const file of [...new Set([...webFiles, ...workspaceFiles])].sort()) {
  if (!webFiles.has(file)) {
    if (!workspaceOnly.has(file)) failures.push(`${file}: unexpected workspace-only source`)
  } else if (!workspaceFiles.has(file)) {
    if (!webOnly.has(file)) failures.push(`${file}: missing from workspace`)
  } else if (!adaptations.has(file)) {
    if (text(join(web, file)) !== text(join(workspace, file))) failures.push(`${file}: shared source differs`)
    else identical += 1
  }
}
for (const [file] of adaptations) {
  if (!webFiles.has(file) || !workspaceFiles.has(file)) failures.push(`${file}: stale platform adaptation`)
}
for (const file of workspaceOnly) {
  if (!workspaceFiles.has(file) || webFiles.has(file)) failures.push(`${file}: workspace-only boundary changed`)
}
for (const file of webOnly) {
  if (!webFiles.has(file) || workspaceFiles.has(file)) failures.push(`${file}: web-only boundary changed`)
}
const webPackage = JSON.parse(readFileSync(join(root, 'frontend/package.json'), 'utf8'))
const workspacePackage = JSON.parse(readFileSync(join(root, 'workspace/package.json'), 'utf8'))
for (const [name, version] of Object.entries(webPackage.dependencies)) {
  if (name.startsWith('@tauri-apps/')) continue
  const other = workspacePackage.dependencies[name] ?? workspacePackage.devDependencies[name]
  if (version !== other) failures.push(`${name}: web ${version}, workspace ${other ?? 'missing'}`)
}
for (const name of ['@tauri-apps/api', 'idb', '@types/react', '@types/react-dom', '@types/node', '@types/react-syntax-highlighter', '@vitejs/plugin-react', 'oxlint', 'typescript', 'vite']) {
  const webVersion = webPackage.dependencies[name] ?? webPackage.devDependencies[name]
  const workspaceVersion = workspacePackage.dependencies[name] ?? workspacePackage.devDependencies[name]
  if (webVersion !== workspaceVersion) failures.push(`${name}: web ${webVersion}, workspace ${workspaceVersion ?? 'missing'}`)
}
const workspaceLock = JSON.parse(readFileSync(join(root, 'workspace/package-lock.json'), 'utf8'))
const lockedPackage = workspaceLock.packages?.['']
for (const group of ['dependencies', 'devDependencies']) {
  const declared = workspacePackage[group] ?? {}
  const locked = lockedPackage?.[group] ?? {}
  for (const name of new Set([...Object.keys(declared), ...Object.keys(locked)])) {
    if (declared[name] !== locked[name]) failures.push(`${name}: workspace lockfile is out of date; run npm install in workspace`)
  }
}
// Tauri's JS API and Rust runtime must share a major/minor release. Checking
// the resolved lockfile versions catches cross-ecosystem drift before bundling.
const tauriApiVersion = workspaceLock.packages?.['node_modules/@tauri-apps/api']?.version
const cargoLock = text(join(root, 'workspace/src-tauri/Cargo.lock'))
const tauriRustVersion = cargoLock.match(/^\[\[package\]\]\nname = "tauri"\nversion = "([^"]+)"/m)?.[1]
const releaseLine = (version) => typeof version === 'string' ? version.match(/^(\d+\.\d+)\./)?.[1] : undefined
if (!releaseLine(tauriApiVersion) || !releaseLine(tauriRustVersion)) {
  failures.push('Tauri: cannot read the locked JS API and Rust runtime versions')
} else if (releaseLine(tauriApiVersion) !== releaseLine(tauriRustVersion)) {
  failures.push(`Tauri: @tauri-apps/api ${tauriApiVersion} and Rust tauri ${tauriRustVersion} must use the same major/minor release`)
}
if (failures.length) {
  console.error(`Shared UI drift (${failures.length}):\n${failures.map((failure) => `  ${failure}`).join('\n')}`)
  process.exitCode = 1
} else {
  console.log(`Shared UI in sync: ${identical} matching files; ${adaptations.size} documented platform adaptations.`)
}
