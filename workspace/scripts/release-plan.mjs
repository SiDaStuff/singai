import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const platforms = [
  ['windows-x64', 'windows-latest', 'x86_64-pc-windows-msvc', 'nsis'],
  ['windows-arm64', 'windows-latest', 'aarch64-pc-windows-msvc', 'nsis'],
  ['windows-x86', 'windows-latest', 'i686-pc-windows-msvc', 'nsis'],
  ['linux-x64', 'ubuntu-24.04', 'x86_64-unknown-linux-gnu', 'deb,appimage'],
  ['linux-arm64', 'ubuntu-24.04-arm', 'aarch64-unknown-linux-gnu', 'deb,appimage'],
  ['macos-arm64', 'macos-15', 'aarch64-apple-darwin', 'dmg,app'],
  ['macos-x64', 'macos-15-intel', 'x86_64-apple-darwin', 'dmg,app'],
]
export function matrix(mac) {
  return platforms.filter(([platform]) => mac || !platform.startsWith('macos-'))
    .map(([platform, runner, target, bundles]) => ({ platform, runner, target, bundles }))
}

const triple = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
function normalize(version) {
  const parts = triple.exec(version)?.slice(1).map(Number)
  // Tauri Android packs major * 1,000,000 + minor * 1,000 + patch.
  if (!parts || parts[0] > 2099 || parts[1] > 999 || parts[2] > 999)
    throw Error('Enter a version like 0.1.4. Minor and patch must be below 1000.')
  return parts.join('.')
}
const code = v => normalize(v).split('.').reduce((a, n) => a * 1000 + Number(n), 0)

export function resolveVersion({ tag, input, configured, source, releases = [] }) {
  const taken = releases.filter(t => triple.test(t)).map(code)
  const newest = Math.max(-1, ...taken)
  if (tag || input) {
    const version = normalize(tag || input)
    if (code(version) <= newest) throw Error('Choose a version higher than every previous release, including betas and drafts.')
    return version
  }
  // A stale repository variable must never override a newer checked-in version.
  const next = Math.max(code(source), configured ? code(configured) : 0, newest + 1)
  return normalize(`${Math.floor(next / 1e6)}.${Math.floor(next / 1000) % 1000}.${next % 1000}`)
}

export function stamp(version) {
  version = normalize(version)
  for (const path of ['src-tauri/tauri.conf.json', 'package.json', 'package-lock.json']) {
    const obj = JSON.parse(readFileSync(path, 'utf8'))
    obj.version = version
    if (obj.packages) obj.packages[''].version = version
    writeFileSync(path, JSON.stringify(obj, null, 2) + '\n')
  }
  for (const path of ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']) {
    const src = readFileSync(path, 'utf8')
    const pattern = /(^name = "workspace"\r?\nversion = ")[^"]+"/m
    if (!pattern.test(src)) throw Error(`Cannot stamp ${path}`)
    writeFileSync(path, src.replace(pattern, (_, prefix) => prefix + version + '"'))
  }
}

function plan(env) {
  const tag = env.GITHUB_REF?.startsWith('refs/tags/v') ? env.GITHUB_REF.slice(10) : ''
  const publish = env.GITHUB_EVENT_NAME === 'workflow_dispatch' || !!tag
  if (publish && env.GITHUB_REPOSITORY !== 'SiDaStuff/singai') throw Error('Configure the application release origin before publishing a fork.')
  if (publish && env.HAS_SIGNING !== 'true') throw Error('Check the Workspace updater signing and Android keystore secrets before publishing.')
  const mac = !publish || env.HAS_APPLE === 'true'
  if (!mac) console.log('::warning::Skipping macOS until all Developer ID and notarization secrets are configured. Other platforms will publish normally.')
  const releases = publish ? JSON.parse(execFileSync('gh', ['release','list','--limit','100','--json','tagName'], { encoding:'utf8' })).map(r => r.tagName) : []
  const source = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).version
  const version = resolveVersion({ tag, input: env.INPUT_VERSION?.trim(), configured: env.SING_WORKSPACE_VERSION, source, releases })
  if (publish && !tag) {
    const existing = execFileSync('git', ['ls-remote', '--tags', 'origin', `refs/tags/v${version}`], {encoding: 'utf8'}).trim()
    if (existing && !existing.startsWith(env.GITHUB_SHA + '\t')) throw Error('This version tag already points to a different commit.')
  }
  const outputs = { version, publish, mac, matrix: JSON.stringify({include: matrix(mac)}) }
  for (const [key,value] of Object.entries(outputs)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
  console.log(`Workspace ${version} · ${publish ? 'publish' : 'build only'} · ${mac ? 'all platforms' : 'Windows, Linux and Android'}`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'stamp') stamp(process.env.VERSION)
  else if (process.argv[2] === 'plan') plan(process.env)
  else throw Error('Expected plan or stamp')
}
