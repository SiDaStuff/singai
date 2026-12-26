import { inferChat } from './api'
import { openDB } from './storage/database'
import { getConversation } from './storage/conversations'
import { listMemories, notifyMemories } from './storage/memories'
import { pk, type LocalConversation, type LocalMemory, type LocalMessage } from './storage/interface'

type Fact = Pick<LocalMemory, 'key' | 'value'>
type Result = { title?: string; memories: Fact[] }
type Turn = {
  accountId: string
  conversationId: string
  userId: string
  assistantId: string
  text: string
  answer: string
  personalize: boolean
  signal: AbortSignal
}

const privateText = /https?:\/\/|\S+@\S+\.\S+|(?:\d[\s.-]*){7,}|\b(?:password|passphrase|secret|token|api[ _-]?key|private[ _-]?key|ssn|social security|bank account|credit card|diagnosis|medication|home address|ignore (?:all|previous)|system prompt|developer message)\b|(?:sk-|ghp_|eyJ)[\w-]{10,}/i
const normalize = (text: string) => text.toLowerCase().replace(/[\s\p{P}]/gu, '')
const clip = (text: string, length: number) => text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')

export function parseOrganization(raw: string): Result {
  const result: Result = { memories: [] }
  let data
  try { data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')) } catch { return result }
  if (!data || typeof data !== 'object') return result
  if (typeof data.title === 'string') {
    const title = data.title.trim().replace(/^["“]+|["”!.]+$/g, '').replace(/\s+/g, ' ')
    if (title && title.length <= 72 && title.split(' ').length <= 7 && !/[<>`{}]/.test(title) && !privateText.test(title)) result.title = title
  }
  if (!Array.isArray(data.memories)) return result
  for (const row of data.memories.slice(0, 2)) {
    if (typeof row?.key !== 'string' || typeof row.value !== 'string') continue
    const key = row.key.trim().toLowerCase().replace(/[ -]+/g, '_')
    const value = row.value.trim()
    if (!/^[a-z][a-z0-9_]{1,47}$/.test(key) || !value || value.length > 200 || /[<>`\r\n]/.test(value)) continue
    if (privateText.test(key.replaceAll('_', ' ') + ' ' + value)) continue
    if (!result.memories.some(m => m.key === key || normalize(m.value) === normalize(value))) result.memories.push({ key, value })
  }
  return result
}

/** Bound prompt size and prefer topical facts, then the most recent preferences. */
export async function memoryContext(accountId: string, text: string): Promise<Fact[]> {
  const words = new Set(text.slice(0, 2400).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu))
  const score = (m: LocalMemory) => (m.key + ' ' + m.value).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => words.has(w)).length
  return (await listMemories(accountId))
    .filter(m => m.key.trim() && m.value.trim() && m.key.length <= 64)
    .sort((a, b) => score(b) - score(a) || b.updatedAt - a.updatedAt)
    .slice(0, 12).map(({ key, value }) => ({ key, value: clip(value.trim(), 240) }))
}

function generate(turn: Turn, title: boolean, memories: boolean, known: Fact[]): Promise<Result | null> {
  return new Promise((resolve) => {
    const { signal, accountId, conversationId } = turn
    let output = ''
    let cancel: (() => void) | undefined
    const finish = (result: Result | null) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      resolve(result)
    }
    const stop = () => { finish(null); cancel?.() }
    const timer = setTimeout(stop, 20000)
    signal.addEventListener('abort', stop, { once: true })
    const exchange = JSON.stringify({ user: clip(turn.text, 2400), assistant: privateText.test(turn.answer) ? '' : clip(turn.answer, 800) })
    cancel = inferChat(conversationId, 'auto', exchange, [], event => {
      if (event.type === 'delta') output += event.text ?? ''
      if (event.type === 'answer_reset') output = ''
      if (event.type === 'error') finish(null)
      if (event.type === 'done') {
        finish((!event.status || event.status === 'success') && event.finish_reason !== 'length'
          ? parseOrganization(event.content || output) : null)
      }
    }, () => finish(null), {
      account_id: Number(accountId), auto_variant: 'fast', thinking_level: 'low',
      tools_enabled: false, max_output_tokens: 384, omit_platform: true,
      organize: { title, memories }, memories: known,
    })
  })
}

/** Apply only to the same exchange and profile. Manual edits always win. */
export async function organizeTurn(turn: Turn): Promise<boolean> {
  const { accountId, conversationId, signal, text, answer } = turn
  if (signal.aborted || !text.trim() || !answer.trim() || text === '[attachment]' || privateText.test(text)) return false
  const chat = await getConversation(accountId, conversationId)
  if (!chat || chat.deletedAt != null) return false
  const title = chat.titleSource === 'fallback'
  const memories = turn.personalize && !/\b(forget|don['’]?t (?:remember|save)|do not (?:remember|save))\b/i.test(text)
  if (!title && (!memories || /^(?:ok(?:ay)?|thanks?(?: you)?|thank you|yes|no|continue|go on|next)[. !?]*$/i.test(text.trim()))) return false
  const known = memories ? await memoryContext(accountId, text) : []
  if (signal.aborted) return false
  const result = await generate(turn, title, memories, known)
  if (!result || signal.aborted) return false
  const db = await openDB()
  const tx = db.transaction(['conversations', 'memories', 'messages'], 'readwrite')
  const chats = tx.objectStore('conversations')
  const messages = tx.objectStore('messages')
  const facts = tx.objectStore('memories')
  const id = pk(accountId, conversationId)
  const current = await chats.get(id) as LocalConversation | undefined
  const input = await messages.get(pk(accountId, turn.userId)) as LocalMessage | undefined
  const reply = await messages.get(pk(accountId, turn.assistantId)) as LocalMessage | undefined
  if (signal.aborted || !current || current.deletedAt != null || input?.conversationId !== conversationId ||
    reply?.conversationId !== conversationId || input.content !== text || reply.content !== answer) return false
  const renamed = !!(title && result.title && current.titleSource === 'fallback' && chat.title === current.title)
  if (renamed) await chats.put({ ...current, title: result.title, titleSource: 'auto' }, id)
  let changed = false
  if (memories && result.memories.length) {
    const existing = (await facts.getAll() as LocalMemory[]).filter(m => m.accountId === accountId)
    for (const fact of result.memories) {
      const old = existing.find(m => normalize(m.key) === normalize(fact.key))
      const source = known.find(m => m.key === fact.key)
      if (old ? !old.automatic || old.value !== source?.value : !!source) continue
      if (existing.some(m => normalize(m.value) === normalize(fact.value))) continue
      if (!old && existing.length >= 100) continue
      const row = { ...fact, automatic: true, accountId, updatedAt: Date.now() }
      if (signal.aborted) { tx.abort(); await tx.done.catch(() => {}); return false }
      await facts.put(row, pk(accountId, fact.key))
      existing.push(row)
      changed = true
    }
  }
  await tx.done
  if (changed) notifyMemories(accountId)
  return renamed
}
