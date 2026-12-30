// Attachment limits + sticky file context.
//
// Product rules under test:
//   * up to 32 files per message,
//   * every uploaded file stays in the conversation's context on later turns,
//   * de-duplication by name+size, bounded by count and decoded bytes,
//   * a re-used image (size 0) gets its real size derived from the payload.

import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
import { openDB, closeDB, DB_NAME } from '../storage/database'
import * as att from '../storage/attachments'
import { newId } from '../storage/interface'
import {
  MAX_FILES_PER_MESSAGE,
  MAX_CONTEXT_FILES,
  dataUrlByteSize,
  formatBytes,
} from '../attachmentLimits'
import { buildStickyAttachments, attachmentSize } from '../attachmentContext'

beforeEach(async () => {
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((res) => {
    req.onsuccess = () => res()
    req.onerror = () => res()
  })
  await openDB()
})

function dataUrl(text: string, mime = 'text/plain'): string {
  return `data:${mime};base64,${btoa(text)}`
}

async function seedUpload(
  accountId: string,
  conversationId: string,
  name: string,
  body: string,
  mime = 'text/plain',
): Promise<void> {
  await att.putAttachment(accountId, {
    id: newId(),
    accountId,
    conversationId,
    kind: 'upload',
    name,
    mime,
    size: body.length,
    blob: new Blob([body], { type: mime }),
    createdAt: Date.now(),
    isImage: mime.startsWith('image/'),
    source: 'upload',
  })
}

describe('attachment limits', () => {
  it('allows 32 files per message and 32 files of forwarded context', () => {
    expect(MAX_FILES_PER_MESSAGE).toBe(32)
    expect(MAX_CONTEXT_FILES).toBe(32)
  })

  it('derives the decoded byte size of a base64 data URL', () => {
    expect(dataUrlByteSize(dataUrl('hello'))).toBe(5)
    expect(dataUrlByteSize('data:text/plain;base64,')).toBe(0)
    expect(dataUrlByteSize('not-a-data-url')).toBe(0)
  })

  it('formats byte sizes for the UI', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })

  it('a re-used image with no measured size gets its real size', () => {
    const a = { name: 'ref.png', mime: 'image/png', size: 0, dataUrl: dataUrl('abcd') }
    expect(attachmentSize(a)).toBe(4)
  })
})

describe('sticky file context', () => {
  it('keeps earlier uploads in context on a later turn (no re-upload)', async () => {
    const aid = 'acct-1'
    const cid = newId()
    await seedUpload(aid, cid, 'notes.md', '# notes')
    await seedUpload(aid, cid, 'data.csv', 'a,b\n1,2\n')

    // A follow-up turn with NO new attachments still forwards both files.
    const forwarded = await buildStickyAttachments(aid, cid, [])
    expect(forwarded.map((a) => a.name).sort()).toEqual(['data.csv', 'notes.md'])
    expect(forwarded.every((a) => a.dataUrl.startsWith('data:'))).toBe(true)
    const saved = await att.listConversationUploads(aid, cid)
    expect(forwarded.every(file => saved.some(local => local.id === file.id && local.name === file.name))).toBe(true)
    const explicit = await buildStickyAttachments(aid, cid, [{ name: 'notes.md', mime: 'text/markdown', size: 7, dataUrl: dataUrl('# notes') }])
    expect(explicit[0].id).toBe(saved.find(file => file.name === 'notes.md')?.id)
  })

  it('puts this message’s files first and never duplicates them', async () => {
    const aid = 'acct-1'
    const cid = newId()
    await seedUpload(aid, cid, 'old.txt', 'old')
    const explicit = { name: 'new.txt', mime: 'text/plain', size: 3, dataUrl: dataUrl('new') }
    const forwarded = await buildStickyAttachments(aid, cid, [explicit])
    expect(forwarded[0].name).toBe('new.txt')
    expect(forwarded.filter((a) => a.name === 'new.txt')).toHaveLength(1)
    expect(forwarded.map((a) => a.name)).toContain('old.txt')
  })

  it('caps forwarded context at 32 files, newest first', async () => {
    const aid = 'acct-1'
    const cid = newId()
    for (let i = 0; i < MAX_CONTEXT_FILES + 4; i++) {
      await seedUpload(aid, cid, `file-${i}.txt`, `body ${i}`)
      // Distinct createdAt ordering (the store sorts newest-first).
      await new Promise((r) => setTimeout(r, 2))
    }
    const forwarded = await buildStickyAttachments(aid, cid, [])
    expect(forwarded).toHaveLength(MAX_CONTEXT_FILES)
    // The newest upload is included; the oldest are dropped.
    expect(forwarded.map((a) => a.name)).toContain('file-' + (MAX_CONTEXT_FILES + 3) + '.txt')
    expect(forwarded.map((a) => a.name)).not.toContain('file-0.txt')
  })

  it('never leaks another account’s files into the context', async () => {
    const cid = newId()
    await seedUpload('acct-A', cid, 'secret.txt', 'secret')
    const forwarded = await buildStickyAttachments('acct-B', cid, [])
    expect(forwarded).toHaveLength(0)
  })
})
