import { type LocalAttachment, type LocalMessage, newId } from './interface'

/** Some older replies only linked the blob back to the message. Reconstruct
 * forward links before display or forking. Never cross chat/account boundaries. */
export function linkMedia(messages: LocalMessage[], media: LocalAttachment[]): LocalMessage[] {
  const byMessage = new Map<string, LocalAttachment[]>()
  for (const item of media) {
    if (!item.messageId) continue
    const list = byMessage.get(item.messageId) ?? []
    list.push(item)
    byMessage.set(item.messageId, list)
  }
  return messages.map(message => {
    const linked = byMessage.get(message.id)?.filter(item => item.accountId === message.accountId && item.conversationId === message.conversationId)
      .sort((a, b) => a.createdAt - b.createdAt) ?? []
    if (message.role === 'assistant') {
      const ids = new Set(message.outputMediaIds ?? [])
      for (const item of linked) {
        if (item.kind === 'generated' && item.mime.startsWith('image/')) ids.add(item.id)
      }
      return ids.size ? { ...message, outputMediaIds: [...ids] } : message
    }
    if (message.role !== 'user') return message
    const files = [...(message.attachments ?? [])]
    for (const item of linked) {
      if (item.kind !== 'upload' || files.some(f => f.mediaId === item.id)) continue
      const index = files.findIndex(f => !f.mediaId && f.name === item.name && f.mime === item.mime)
      const file = { name: item.name, mime: item.mime, size: item.size, mediaId: item.id }
      if (index === -1) files.push(file)
      else files[index] = file
    }
    return files.length ? { ...message, attachments: files } : message
  })
}

/** Copy only selected rows and their transitive media ancestors. A missing
 * reference must never silently turn a complete conversation into a partial one. */
export function branchRows(accountId: string, sourceId: string, forkId: string, messages: LocalMessage[], media: LocalAttachment[]) {
  const owned = media.filter(m => m.accountId === accountId && m.conversationId === sourceId)
  const mediaById = new Map(owned.map(item => [item.id, item]))
  const selected = linkMedia(messages.filter(m => m.accountId === accountId && m.conversationId === sourceId), owned)
  const messageIds = new Map(selected.map(m => [m.id, newId()]))
  const mediaIds = new Map<string, string>()
  const pending = selected.flatMap(m => [...(m.attachmentIds ?? []), ...(m.outputMediaIds ?? []), ...(m.attachments ?? []).flatMap(f => f.mediaId ? [f.mediaId] : [])])
  while (pending.length) {
    const id = pending.pop()!
    if (mediaIds.has(id)) continue
    const item = mediaById.get(id)
    if (!item) throw new Error('A linked file is missing from this device. Restore the file or fork an earlier reply.')
    mediaIds.set(id, newId())
    if (item.parentMediaId && mediaById.has(item.parentMediaId)) pending.push(item.parentMediaId)
  }
  const mapped = (id: string) => mediaIds.get(id)!
  return {
    media: owned.filter(item => mediaIds.has(item.id)).map(item => ({
      ...item, id: mapped(item.id), conversationId: forkId,
      messageId: item.messageId ? messageIds.get(item.messageId) : undefined,
      parentMediaId: item.parentMediaId ? mediaIds.get(item.parentMediaId) : undefined,
    })),
    messages: selected.map(message => ({
      ...message, id: messageIds.get(message.id)!, conversationId: forkId,
      attachmentIds: message.attachmentIds?.map(mapped),
      outputMediaIds: message.outputMediaIds?.map(mapped),
      attachments: message.attachments?.map(file => file.mediaId ? { ...file, mediaId: mapped(file.mediaId) } : file),
    })),
  }
}
