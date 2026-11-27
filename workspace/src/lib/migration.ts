// Legacy-conversation migration (Part 2): import the user's legacy server
// conversations into local (IndexedDB) storage. Each server conversation maps to
// a new local UUID (stable per import); ownership is enforced by account
// partition. The migration endpoint is temporary and this module is the only
// place that touches its output.

import * as conv from './storage/conversations'
import * as msgs from './storage/messages'
import { newId, type LocalConversation, type LocalMessage } from './storage/interface'
import type { MigrationExport } from './api'

/** Result of an import, used for the confirmation report. */
export interface MigrationResult {
  conversationCount: number
  messageCount: number
  /** serverConversationId -> localConversationId (for later cleanup/verify). */
  mapping: Record<string, string>
  verified: boolean
}

/** Import every conversation in `export` into this account's local storage.
 *  Idempotent per mapping (a fresh mapping is generated each run). Returns a
 *  result the caller can show as a summary and use to verify integrity. */
export async function importMigration(
  accountId: string | number,
  data: MigrationExport,
): Promise<MigrationResult> {
  const aid = String(accountId)
  const mapping: Record<string, string> = {}
  let messageCount = 0

  const sorted = [...data.conversations].sort((a, b) => a.created_at - b.created_at)
  for (const c of sorted) {
    const localId = newId()
    mapping[String(c.id)] = localId
    const now = Date.now()
    const rec: LocalConversation = {
      id: localId,
      accountId: aid,
      title: c.title || 'New conversation',
      pinned: false,
      archived: false,
      createdAt: c.created_at * 1000 || now,
      updatedAt: c.updated_at * 1000 || now,
    }
    await conv.putConversation(aid, rec)

    // Persist messages in order, each with a stable local id.
    const ms = [...c.messages].sort((a, b) => a.created_at - b.created_at)
    for (const m of ms) {
      if (m.role !== 'user' && m.role !== 'assistant') continue
      const localMsgId = newId()
      const recM: LocalMessage = {
        id: localMsgId,
        accountId: aid,
        conversationId: localId,
        role: m.role,
        content: m.content,
        createdAt: (m.created_at || 0) * 1000 || Date.now(),
      }
      await msgs.putMessage(aid, recM)
      messageCount += 1
    }
  }

  // Verification: re-read and compare counts (integrity check).
  let expectedConv = 0
  let expectedMsg = 0
  for (const c of data.conversations) {
    expectedConv += 1
    expectedMsg += c.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length
  }
  const localConvs = await conv.listConversations(aid)
  const localMsgCount = await countLocalMessages(aid)
  const verified =
    localConvs.length === expectedConv &&
    localMsgCount === expectedMsg &&
    Object.keys(mapping).length === data.conversations.length

  return { conversationCount: expectedConv, messageCount: expectedMsg, mapping, verified }
}

async function countLocalMessages(accountId: string): Promise<number> {
  const convs = await conv.listConversations(accountId)
  let n = 0
  for (const c of convs) n += (await msgs.listMessages(accountId, c.id)).length
  return n
}