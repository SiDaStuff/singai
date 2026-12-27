import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matrix, resolveVersion, stamp } from './release-plan.mjs'
import { manifests, requiredAssets } from './release-assets.mjs'

test('blank dispatch picks a fresh version, including after beta and older release names', () => {
  const defaults = { source:'0.1.4', configured:'0.1.3' }
  assert.equal(resolveVersion({...defaults, releases:['0.1.2']}), '0.1.4')
  assert.equal(resolveVersion({...defaults, releases:['0.1.2','v0.1.9','workspace-beta']}), '0.1.10')
  assert.equal(resolveVersion({...defaults, releases:['v0.1.999']}), '0.2.0')
  assert.equal(resolveVersion({...defaults, tag:'v0.3.0', input:'0.2.0'}), '0.3.0')
  assert.equal(resolveVersion({...defaults, input:'v0.3.0'}), '0.3.0')
  assert.equal(resolveVersion({...defaults, configured:'0.4.0'}), '0.4.0')
})

test('rejects stale, ambiguous and unsafe versions before a build starts', () => {
  for (const input of ['0.1.4', 'v0.1.1', '0.1.5-beta', '1.1000.0', '1.2.03','1.2.3\nextra','$(pwd)']) {
    assert.throws(() => resolveVersion({ input, releases: ['v0.1.4'] }))
  }
})

test('one version is stamped into Tauri, Cargo, npm and both lockfiles', () => {
  const root = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), 'workspace-version-'))
  try {
    mkdirSync(join(dir,'src-tauri'))
    for (const file of ['package.json','package-lock.json','src-tauri/tauri.conf.json','src-tauri/Cargo.toml','src-tauri/Cargo.lock']) {
      writeFileSync(join(dir,file),readFileSync(new URL('../' + file,import.meta.url)))
    }
    process.chdir(dir)
    stamp('1.22.3')
    for (const file of ['package.json','package-lock.json','src-tauri/tauri.conf.json']) {
      const obj = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(obj.version,'1.22.3')
      if (obj.packages) assert.equal(obj.packages[''].version, obj.version)
    }
    for (const file of ['src-tauri/Cargo.toml','src-tauri/Cargo.lock']) assert.match(readFileSync(file,'utf8'),/name = "workspace"\r?\nversion = "1\.22\.3"/)
  } finally { process.chdir(root); rmSync(dir,{recursive:true,force:true}) }
})

function fixture(mac) {
  const version = '0.2.1'
  const assets = new Map(requiredAssets(version,mac).map(({name}) => [name,{signature:'test',sha256:'aa'.repeat(32)}]))
  return { version, mac, channel: 'stable', notes: 'Update test', assets }
}

test('update feed serves the correct package for every target and links only installers on the website', () => {
  const { latest, downloads, body, checksums } = manifests(fixture(true))
  const p = latest.platforms
  assert.equal(matrix(true).length,7)
  assert.equal(Object.keys(p).length,13)
  assert.equal(downloads.platforms.length,4)
  assert.equal(checksums.trim().split('\n').length,16)
  assert.ok(p['windows-i686'].url.endsWith('windows-x86-setup.exe'))
  assert.ok(p['linux-aarch64-deb'].url.endsWith('linux-arm64.deb'))
  assert.ok(p['linux-aarch64'].url.endsWith('linux-arm64.AppImage'))
  assert.ok(p['darwin-x86_64'].url.endsWith('macos-x64.app.tar.gz'))
  assert.ok(p['android-i686'].url.endsWith('android-x86.apk'))
  assert.ok(p['android-x86_64'].url.endsWith('android-x86_64.apk'))
  assert.equal(p['android-aarch64'].sha256,'aa'.repeat(32))
  for (const row of downloads.platforms) {
    assert.equal(row.url,row.architectures[0].url)
    for (const file of row.architectures) {
      assert.ok(file.url.startsWith('https://github.com/SiDaStuff/singai/releases/download/v0.2.1/Workspace-0.2.1-'))
      assert.match(file.url,/\.(exe|dmg|AppImage|apk)$/)
      assert.ok(body.includes(file.url))
    }
  }
})

test('without Apple credentials only macOS is skipped, incomplete or unsigned releases fail closed', () => {
  const args = fixture(false)
  const { latest, downloads } = manifests(args)
  assert.equal(matrix(false).length,5)
  assert.equal(downloads.platforms.length,3)
  assert.equal(latest.platforms['darwin-aarch64'],undefined)
  const first = args.assets.keys().next().value
  args.assets.get(first).signature = ''
  assert.throws(() => manifests(args), /signature/)
  args.assets.delete(first)
  assert.throws(() => manifests(args), /number/)
})
