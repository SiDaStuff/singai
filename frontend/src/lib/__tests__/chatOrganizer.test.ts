import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { inferChat, type StreamUpdate } from '../api'
import { organizeTurn, memoryContext, parseOrganization } from '../chatOrganizer'
import { getConversation, putConversation, updateTitle, setDeleted } from '../storage/conversations'
import { putMessage } from '../storage/messages'
import { getMemory, putMemory, listMemories, clearMemories, deleteMemory } from '../storage/memories'

vi.mock('../api', () => ({ inferChat: vi.fn() }))
const turn = { accountId: '7', conversationId: 'thread', userId: 'u', assistantId: 'a', text: 'I prefer TypeScript for my web projects.', answer: 'Sure.', personalize: true, signal: new AbortController().signal }
let complete: (value: StreamUpdate) => void
const cancel = vi.fn()
const reply = (value = 'The user prefers TypeScript.') => complete({ type: 'done', status: 'success', content: JSON.stringify({ title: 'Web project language preferences', memories: [{ key: 'web_language', value }] }) })
async function pending() {
  vi.clearAllMocks()
  const done = organizeTurn(turn)
  await vi.waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
  return { done }
}
beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(inferChat).mockImplementation((_id, _model, _text, _context, onEvent) => { complete = onEvent; return cancel })
  await clearMemories('7')
  await putConversation('7', { id: 'thread', accountId: '7', title: 'Temporary', titleSource: 'fallback', pinned: false, archived: false, createdAt: 1, updatedAt: 1 })
  await putMessage('7', { accountId: '7', conversationId: 'thread', role: 'user', content: turn.text, id: 'u', createdAt: 2 })
  await putMessage('7', { accountId: '7', conversationId: 'thread', role: 'assistant', content: turn.answer, id: 'a', createdAt: 3 })
})
it('uses tool-free Auto Fast, saves only for this account and replaces the fallback once', async () => {
  await putMemory('8', 'private', 'Other account')
  const job = await pending()
  expect(inferChat).toHaveBeenCalledWith('thread', 'auto', JSON.stringify({ user: turn.text, assistant: 'Sure.' }), [], expect.any(Function), expect.any(Function), expect.objectContaining({ account_id: 7, tools_enabled: false, auto_variant: 'fast', memories: [], organize: { title: true, memories: true } }))
  reply()
  expect(await job.done).toBe(true)
  expect(await getConversation('7', 'thread')).toMatchObject({ titleSource: 'auto', title: 'Web project language preferences' })
  expect(await getMemory('8', 'web_language')).toBeUndefined()
  expect(await memoryContext('7', 'web projects')).toEqual([{ key: 'web_language', value: 'The user prefers TypeScript.' }])
  const second = await pending()
  expect(vi.mocked(inferChat).mock.calls[0][6]?.organize).toEqual({ title: false, memories: true })
  reply('The user prefers Rust.')
  await second.done
  expect(await listMemories('7')).toMatchObject([{ value: 'The user prefers Rust.' }])
})
it('preserves a manual rename and edited memory made during inference', async () => {
  const job = await pending()
  await updateTitle('7', 'thread', 'Mine')
  await putMemory('7', 'web_language', 'Manual preference')
  reply()
  expect(await job.done).toBe(false)
  expect((await getConversation('7', 'thread'))?.title).toBe('Mine')
  expect((await getMemory('7', 'web_language'))?.value).toBe('Manual preference')
})
it('does not recreate a deleted memory or process a trashed conversation', async () => {
  const first = await pending()
  reply()
  await first.done
  const second = await pending()
  await deleteMemory('7', 'web_language')
  reply('Updated')
  await second.done
  expect(await listMemories('7')).toEqual([])
  const third = await pending()
  await setDeleted('7', 'thread', true)
  reply()
  await third.done
  expect(await listMemories('7')).toEqual([])
})
it('does not send or save facts with personalization off even when a model returns them', async () => {
  await putMemory('7', 'key', 'Something private')
  const done = organizeTurn({ ...turn, personalize: false })
  await vi.waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
  expect(vi.mocked(inferChat).mock.calls[0][6]).toMatchObject({ memories: [], organize: { title: true, memories: false } })
  reply()
  expect(await done).toBe(true)
  expect(await getMemory('7', 'web_language')).toBeUndefined()
  expect(await organizeTurn({ ...turn, personalize: false })).toBe(false)
  expect(inferChat).toHaveBeenCalledOnce()
})
it('cancels obsolete work and ignores malformed and sensitive outputs', async () => {
  const controller = new AbortController()
  const done = organizeTurn({ ...turn, signal: controller.signal })
  await vi.waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
  controller.abort()
  reply()
  expect(await done).toBe(false)
  expect(cancel).toHaveBeenCalledOnce()
  expect(await listMemories('7')).toEqual([])
  expect(parseOrganization('oops')).toEqual({ memories: [] })
  expect(parseOrganization('{"title":"private@example.org","memories":[{"key":"api_key","value":"123456"}]}')).toEqual({ memories: [] })
})

it('rejects one-off projects even when the organizer offers a summary', async () => {
  const project = { key: 'website project', value: 'Building an AI website named Neura (neura-ai.html). The user wants the chat demo to respond.' }
  expect(parseOrganization(JSON.stringify({ memories: [project, { ...project, key: 'design_preference' }] })).memories).toEqual([])
  const task = { ...turn, text: 'Build a dark website called Neura.' }
  await putMessage('7', { accountId: '7', conversationId: 'thread', role: 'user', content: task.text, id: 'u', createdAt: 2 })
  const done = organizeTurn(task)
  await vi.waitFor(() => expect(inferChat).toHaveBeenCalledOnce())
  expect(vi.mocked(inferChat).mock.calls[0][6]?.organize).toEqual({ title: true, memories: false })
  reply('The user likes dark websites.')
  await done
  expect(await listMemories('7')).toEqual([])
})
