import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { matrix, resolveVersion } from './release-plan.mjs'

const repo = 'https://github.com/SiDaStuff/singai/releases'
const android = { arm64: 'aarch64', armv7: 'armv7', x86: 'i686', x86_64: 'x86_64' }
const labels = { windows: 'Windows', linux: 'Linux', macos: 'macOS', android: 'Android' }
const desktopArch = { x64: 'x86_64', x86: 'i686', arm64: 'aarch64' }

// Only these files can go into a public release. A missing build, a stale file
// or a naming mismatch fails the release before publishing anything.
export function requiredAssets(version, mac) {
  const files = []
  function add(os, arch, suffix, target, web = true) {
    files.push({ os, arch, name: `Workspace-${version}-${os}-${arch}${suffix}`, target, web })
  }
  for (const { platform } of matrix(mac)) {
    const [os, arch] = platform.split('-')
    const cpu = desktopArch[arch]
    switch (os) {
      case 'windows': add(os, arch, '-setup.exe', `windows-${cpu}`); break
      case 'linux':
        add(os, arch, '.AppImage', `linux-${cpu}`)
        add(os, arch, '.deb', `linux-${cpu}-deb`, false)
        break
      case 'macos':
        add(os, arch, '.dmg')
        add(os, arch, '.app.tar.gz', `darwin-${cpu}`, false)
        break
    }
  }
  for (const [arch, cpu] of Object.entries(android)) add('android', arch, '.apk', `android-${cpu}`)
  add('android', 'play', '.aab', undefined, false)
  return files
}

export function manifests({ version, notes, mac, assets, channel }) {
  const platforms = {}, rows = new Map()
  const base = `${repo}/download/v${version}/`
  const required = requiredAssets(version, mac)
  if (required.length !== assets.size) throw Error('Unexpected number of release assets')
  const links = []
  for (const { os, arch, name, target, web } of required) {
    const asset = assets.get(name)
    if (!asset || !/^[a-f0-9]{64}$/.test(asset.sha256)) throw Error(`Missing or invalid ${name}`)
    const url = base + name
    if (target) {
      if (!asset.signature) throw Error(`Missing signature for ${name}`)
      platforms[target] = { url, signature: asset.signature, sha256: asset.sha256 }
    }
    if (web) {
      if (!rows.has(os)) rows.set(os, { platform: os, label: labels[os], version, enabled: true, url, architectures: [] })
      rows.get(os).architectures.push({ arch, url })
    }
    if (web || name.endsWith('.deb')) links.push(`| ${labels[os]} | ${arch} | [${name}](${url}) |`)
  }
  const latest = { version, notes, channel, pub_date: new Date().toISOString(), platforms }
  const downloads = { latest_version: version, notes, platforms: [...rows.values()] }
  const body = [notes, '', '## Install Workspace', '', 'Choose your device and processor. Each link downloads the installer directly.', '',
    '| Platform | Processor | Download |', '| --- | --- | --- |', ...links, '',
    'Already using a version with automatic updates? Open Settings and check for updates.', ''].join('\n')
  const checksums = required.map(({name}) => `${assets.get(name).sha256}  ${name}\n`).join('')
  return { latest, downloads, body, checksums }
}

export function signAsset(path, name, version, publicKey) {
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY || !process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) throw Error('Missing updater signing credentials')
  // Use the locked Tauri CLI. Sign final filenames so the native updater can
  // authenticate architecture, package format and version before installation.
  execFileSync(process.execPath, ['node_modules/@tauri-apps/cli/tauri.js','signer','sign','--app-version',version,path], { stdio: 'ignore' })
  const sig = readFileSync(path + '.sig', 'utf8').trim()
  const [, raw, comment] = Buffer.from(sig, 'base64').toString('utf8').split(/\r?\n/)
  const key = Buffer.from(publicKey, 'base64').toString('utf8').split(/\r?\n/)[1]
  if (!Buffer.from(raw, 'base64').subarray(2, 10).equals(Buffer.from(key, 'base64').subarray(2, 10)) ||
      !comment.split('\t').includes('file:' + name) || !comment.split('\t').includes('version:' + version)) {
    throw Error(`Check the updater public key and signed version for ${name}`)
  }
  return sig
}

function prepare() {
  const { VERSION: version, MAC, CHANNEL: channel, RELEASE_NOTES, GITHUB_STEP_SUMMARY } = process.env
  if (resolveVersion({ input: version }) !== version || !['stable','beta'].includes(channel)) throw Error('Invalid release inputs')
  const mac = MAC === 'true'
  const notes = RELEASE_NOTES?.trim() || `Workspace ${version}${channel === 'beta' ? ' beta' : ''}`
  if (notes.length > 4000) throw Error('Release notes must be 4000 characters or fewer.')
  const publicKey = JSON.parse(readFileSync('src-tauri/tauri.conf.json','utf8')).plugins.updater.pubkey
  const files = requiredAssets(version, mac)
  const folder = 'release'
  const onDisk = readdirSync(folder)
  if (onDisk.length !== files.length || onDisk.some(name => !files.some(f => f.name === name))) throw Error(`Unexpected release files: ${onDisk.join(', ')}`)
  const assets = new Map()
  for (const { name, target } of files) {
    const path = join(folder, name)
    const stat = statSync(path)
    if (!stat.isFile() || !stat.size || stat.size > 512 * 1024 ** 2) throw Error(`Invalid size for ${name}`)
    const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex')
    const signature = target ? signAsset(path, name, version, publicKey) : undefined
    assets.set(name, { sha256, signature })
  }
  const { latest, downloads, body, checksums } = manifests({ version, notes, mac, assets, channel })
  writeFileSync('release/latest.json', JSON.stringify(latest, null, 2))
  writeFileSync('release/downloads.json', JSON.stringify(downloads, null, 2))
  writeFileSync('release/SHA256SUMS', checksums)
  writeFileSync('release-notes.md', body)
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `Staged [Workspace ${version}](${repo}/tag/v${version}) for publication.\n\n${body}`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) prepare()
