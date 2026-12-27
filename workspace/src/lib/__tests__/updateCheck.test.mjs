// Run under Node 22.18+ with node --test src/lib/__tests__/updateCheck.test.mjs.
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { UpdateManager } from '../updateCheck.ts'

beforeEach(() => {
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
  } })
})

const release = { version: '0.2.1', notes: 'New features', url: 'https://github.com/SiDaStuff/singai/releases', manual: false }
function fixture(overrides = {}) {
  const calls = []
  const manager = new UpdateManager({
    async check(channel) { calls.push(['check', channel]); return release },
    async download(version) { calls.push(['download', version]) },
    async install(version) { calls.push(['install', version]) },
    ...overrides,
  })
  return { manager, calls }
}
const ready = async () => () => {}

test('automatic checks stage a release once, surface progress and never install without explicit consent', async () => {
  const { manager, calls } = fixture({ async download(version, report) {
    calls.push(['download', version])
    report({ downloaded: 123, total: null })
    assert.deepEqual(manager.snapshot().progress, { downloaded: 123, total: null })
    await manager.check()
    await manager.install(ready)
  } })
  await Promise.all([manager.check(true), manager.check(true)])
  assert.equal(manager.snapshot().phase, 'ready')
  manager.dismiss()
  await manager.check(true)
  assert.equal(manager.snapshot().dismissed, true)
  assert.deepEqual(calls, [['check', 'stable'], ['download', release.version]])
  await Promise.all([manager.install(ready), manager.install(ready)])
  assert.deepEqual(calls.slice(2), [['install', release.version]])
})

test('manual preferences persist, prevent background requests, and allow deliberate checks and downloads', async () => {
  fixture().manager.configure({ automatic: false, channel: 'beta' })
  const { manager, calls } = fixture()
  await manager.check(true)
  assert.deepEqual(calls, [])
  await manager.check()
  assert.equal(manager.snapshot().phase, 'available')
  assert.deepEqual(calls, [['check', 'beta']])
  await manager.download()
  manager.configure({ channel: 'stable' })
  assert.equal(manager.snapshot().release, null)
  await manager.install(ready)
  assert.deepEqual(calls, [['check', 'beta'], ['download', release.version]])
})

test('no update and store-managed installs do not call the native downloader', async () => {
  for (const result of [null, { ...release, manual: true }]) {
    const { manager, calls } = fixture({ check: async () => result })
    await manager.check()
    assert.equal(manager.snapshot().phase, result ? 'available' : 'current')
    await manager.download()
    await manager.install(ready)
    assert.deepEqual(calls, [])
  }
})

test('failed checks and downloads are retryable without losing the release notes', async () => {
  let checks = 0, downloads = 0
  const { manager } = fixture({
    async check() { if (!checks++) throw Error('Offline'); return release },
    async download() { if (!downloads++) throw Error('Failed to verify') },
  })
  await manager.check()
  assert.equal(manager.snapshot().error, 'Offline')
  await manager.check()
  assert.equal(manager.snapshot().phase, 'available')
  assert.equal(manager.snapshot().error, 'Failed to verify')
  assert.equal(manager.snapshot().release.notes, release.notes)
  await manager.download()
  assert.equal(manager.snapshot().phase, 'ready')
  assert.equal(manager.snapshot().error, '')
})

test('unsafe restarts are blocked, a permission error preserves the APK, and damaged files require a new download', async () => {
  let installs = 0, discarded = 0
  const { manager } = fixture({ async install() {
    if (!installs++) throw 'Allow installation in Android settings.'
    throw 'Download again to replace the missing or damaged update.'
  } })
  const prepare = async () => () => { discarded++ }
  await manager.check()
  await manager.install(async () => { throw Error('Active task') })
  assert.equal(installs, 0)
  assert.equal(manager.snapshot().error, 'Active task')
  await manager.install(prepare)
  assert.equal(manager.snapshot().phase, 'ready')
  assert.equal(manager.snapshot().error, 'Allow installation in Android settings.')
  await manager.install(prepare)
  assert.equal(manager.snapshot().phase, 'available')
  assert.equal(discarded, 2)
  await manager.download()
  assert.equal(manager.snapshot().phase, 'ready')
})
