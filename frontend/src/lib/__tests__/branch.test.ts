import { expect, it } from 'vitest'
import { branchRows, linkMedia } from '../storage/branch'
import type { LocalAttachment, LocalMessage } from '../storage/interface'

const base = { accountId: '7', conversationId: 'source', createdAt: 1 }
const selected: LocalMessage[] = [
  { ...base, id: 'q', role: 'user', content: 'Image', attachments: [{ name: 'src.png', mime: 'image/png', size: 3 }] },
  { ...base, id: 'a', role: 'assistant', content: 'New', createdAt: 2 },
]
const original: LocalAttachment = {
  ...base, id: 'in', messageId: 'q', kind: 'upload', name: 'src.png', mime: 'image/png', size: 3,
  blob: new Blob(['src']), source: 'upload',
}
const edited: LocalAttachment = { ...original, id: 'out', kind: 'generated', source: 'edited', parentMediaId: 'in', messageId: 'a', createdAt: 2 }

it('repairs legacy links and remaps both directions of a multi-version branch', () => {
  const next: LocalAttachment = { ...edited, id: 'next', parentMediaId: 'out', createdAt: 3 }
  const media = [next, original, edited, { ...edited, messageId: 'later', id: 'future' },
    { ...edited, accountId: '9', id: 'private' }, { ...edited, conversationId: 'other', id: 'wrong' }]
  const linked = linkMedia(selected, media)
  expect(linked[0].attachments?.map(row => row.mediaId)).toEqual(['in'])
  expect(linked[1].outputMediaIds).toEqual(['out', 'next'])
  const fork = branchRows('7', 'source', 'fork', selected, media)
  expect(fork.media).toHaveLength(3)
  const [newer, input, output] = fork.media
  expect(newer.parentMediaId).toBe(output.id)
  expect(output.parentMediaId).toBe(input.id)
  expect(input.id).not.toBe('in')
  expect(output.messageId).toBe(fork.messages[1].id)
  expect(input.messageId).toBe(fork.messages[0].id)
  expect(fork.messages[1].outputMediaIds).toEqual([output.id, newer.id])
  expect(fork.messages[0].attachments?.[0].mediaId).toBe(input.id)
  expect(fork.media.every(item => item.conversationId === 'fork' && item.accountId === '7')).toBe(true)
  expect(selected[0].attachments?.[0].mediaId).toBeUndefined()
})

it('copies an unlinked ancestor and refuses an unavailable or foreign file', () => {
  const fork = branchRows('7', 'source', 'branch', selected.slice(1), [edited, original])
  expect(fork.media).toHaveLength(2)
  expect(fork.media[1].messageId).toBeUndefined()
  const input = [{ ...selected[0], attachmentIds: ['in'] }]
  expect(() => branchRows('7', 'source', 'branch', input, [{ ...original, accountId: 'other' }])).toThrow(/missing/)
})
