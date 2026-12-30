import 'fake-indexeddb/auto'
import { Blob as NodeBlob } from 'node:buffer'
import { beforeEach, describe, expect, it } from 'vitest'
import { pythonFiles, savePythonFiles } from '../pythonFiles'
import { closeDB, openDB, DB_NAME } from '../storage/database'
import { putAttachment } from '../storage/attachments'
import { getDocument, putDocument } from '../storage/documents'
import { binarySource } from '../artifactPreview'

beforeEach(async () => {
  await closeDB()
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
  await openDB()
})

describe('Python files', () => {
  it('mounts original binary bytes and full artifacts with account and conversation isolation', async () => {
    const bytes = new Uint8Array([73, 68, 51, 0, 255, 128, 1, 2])
    for (const [accountId, conversationId, id] of [['a', 'c', 'audio'], ['b', 'c', 'other-account'], ['a', 'other', 'other-chat']]) {
      await putAttachment(accountId, { id, accountId, conversationId, name: id + '.mp3', mime: 'audio/mpeg', kind: 'upload', size: bytes.length, blob: new NodeBlob([bytes]) as unknown as Blob, createdAt: 1 })
    }
    const content = '界🧭'.repeat(400_000)
    await putDocument({ id: 'large', accountId: 'a', conversationId: 'c', name: 'large.txt', kind: 'txt', content, createdAt: 1, updatedAt: 1 })
    const input = await pythonFiles('a', 'c')
    expect(input.files.map(file => file.name).sort()).toEqual(['audio.mp3', 'large.txt'])
    expect(input.files.find(file => file.id === 'audio')?.bytes).toEqual(bytes)
    expect(input.artifacts['large.txt']).toBe(content)
    expect(new TextDecoder().decode(input.files.find(file => file.name === 'large.txt')!.bytes)).toBe(content)
  })

  it('saves exact output bytes as artifacts and returns metadata without base64 payloads', async () => {
    const bytes = new Uint8Array([255, 0, 128, 73, 68, 51])
    const stdout = 'complete output 🧭'.repeat(20_000)
    const result = await savePythonFiles('a', 'c', { ok: true, stdout, files: [{ name: 'mix/edited.mp3', bytes }, { name: 'report.csv', bytes: new TextEncoder().encode('size,bytes\r\nfile,6\r\n') }] }) as { stdout: string; files: unknown[] }
    expect(result.stdout).toBe(stdout)
    expect(result.files).toHaveLength(2)
    expect(result.files[0]).toMatchObject({ name: 'mix/edited.mp3', size: 6, link: '#artifact/mix%2Fedited.mp3' })
    expect(result.files[0]).not.toHaveProperty('bytes')
    const doc = (await getDocument('a', 'mix/edited.mp3', 'c'))!
    expect(binarySource(doc)?.bytes).toEqual(bytes)
    expect((await getDocument('a', 'report.csv', 'c'))?.content).toBe('size,bytes\r\nfile,6\r\n')
    expect(await getDocument('b', 'mix/edited.mp3', 'c')).toBeUndefined()
    expect(await getDocument('a', 'mix/edited.mp3', 'other')).toBeUndefined()
    expect((await pythonFiles('a', 'c')).files.find(file => file.name === 'mix/edited.mp3')?.bytes).toEqual(bytes)
  })

  it('rejects invalid output paths and preserves empty binary files', async () => {
    for (const name of ['../outside.mp3', '/absolute.mp3', 'nested/../file', 'bad\\file', 'bad\u0000file']) {
      await expect(savePythonFiles('a', 'c', { files: [{ name, bytes: new Uint8Array([1]) }] })).rejects.toThrow('invalid output file')
    }
    await savePythonFiles('a', 'c', { files: [{ name: 'empty.bin', bytes: new Uint8Array() }] })
    expect(binarySource((await getDocument('a', 'empty.bin', 'c'))!)?.bytes.length).toBe(0)
  })

  it('mounts old mislabeled artifacts verbatim and reports their format honestly', async () => {
    await putDocument({ id: 'old', accountId: 'a', conversationId: 'c', name: 'old.pdf', kind: 'pdf', content: 'An old plain-text artifact\r\n', createdAt: 1, updatedAt: 1 })
    const input = await pythonFiles('a', 'c')
    expect(new TextDecoder().decode(input.files[0].bytes)).toBe('An old plain-text artifact\r\n')
    expect(input.files[0].mime).toBe('text/plain')
    expect(input.warnings).toHaveLength(1)
  })
})
