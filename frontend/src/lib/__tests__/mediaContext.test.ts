// Part 1/9 tests: the persistent media-context registry — images persist in
// IndexedDB, follow-ups retrieve them automatically, versions/ancestry work,
// originals are never overwritten, and accounts stay isolated.

import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
import { openDB, closeDB, DB_NAME } from '../storage/database'
import * as att from '../storage/attachments'
import * as conv from '../storage/conversations'
import * as msgs from '../storage/messages'
import { newId } from '../storage/interface'
import {
  selectMediaForTurn,
  saveMediaContext,
  currentWorkingImage,
  mediaAncestry,
  storedToAttachment,
} from '../mediaContext'

function pngBlob(tag: number): Blob {
  // Not a real PNG — jsdom/fake-indexeddb never decode it; only size/mime matter.
  return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, tag, 0, 0])], { type: 'image/png' })
}

beforeEach(async () => {
  await closeDB()
  const req = indexedDB.deleteDatabase(DB_NAME)
  await new Promise<void>((res) => {
    req.onsuccess = () => res()
    req.onerror = () => res()
  })
  await openDB()
})

let t = 1
async function seedConv(aid: string): Promise<string> {
  const id = newId()
  await conv.putConversation(aid, {
    id,
    accountId: aid,
    title: 'T',
    pinned: false,
    archived: false,
    createdAt: t++,
    updatedAt: t++,
  })
  return id
}

describe('media context registry', () => {
  it('persists a user-uploaded image with metadata', async () => {
    const aid = 'acct-1'
    const cid = await seedConv(aid)
    const id = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(1),
      name: 'logo.png',
      mime: 'image/png',
      source: 'upload',
    })
    const got = await att.getAttachment(aid, id)
    expect(got?.source).toBe('upload')
    // Canonical representation is the Blob — one copy, never base64 in storage.
    expect(got?.blob).toBeTruthy()
    expect(got?.mime).toBe('image/png')
    // The Blob can be re-encoded to a data URL on demand (no duplicate stored).
    const url = await att.blobToDataUrl(got!)
    expect(url.startsWith('data:image/png')).toBe(true)
  })

  it('grading: generated images persist locally and link to a parent (version graph)', async () => {
    const aid = 'acct-1'
    const cid = await seedConv(aid)
    // Original upload
    const origId = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(1),
      name: 'base.png',
      mime: 'image/png',
      source: 'upload',
    })
    // Generated version 1 derived from it
    const v1 = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(2),
      name: 'gen1.png',
      mime: 'image/png',
      source: 'generated',
      parentMediaId: origId,
      opPrompt: 'a logo',
    })
    // Edited version 2 from v1
    const v2 = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(3),
      name: 'edit2.png',
      mime: 'image/png',
      source: 'edited',
      parentMediaId: v1,
      opPrompt: 'make it darker',
    })
    // All still available
    const all = await att.listConversationImages(aid, cid)
    expect(all.length).toBe(3)
    // Originals are never overwritten: v2 has a different id and v1 still exists.
    expect(v2).not.toBe(origId)
    expect(all.some((a) => a.id === origId && a.source === 'upload')).toBe(true)
    // Ancestry from v2 -> v1 -> orig
    const chain = mediaAncestry(all.find((a) => a.id === v2)!, all)
    expect(chain.map((a) => a.id)).toEqual([v2, v1, origId])
  })

  it('a follow-up edit automatically retrieves the most recent working image (no re-upload)', async () => {
    const aid = 'acct-1'
    const cid = await seedConv(aid)
    const orig = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(1), name: 'base.png', mime: 'image/png', source: 'upload',
    })
    await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(2), name: 'edit.png', mime: 'image/png', source: 'edited', parentMediaId: orig,
    })
    // User says "make it darker" — the latest (edited) version must be selected.
    const { media } = await selectMediaForTurn(aid, cid, 'make it darker', [])
    expect(media.length).toBe(1)
    // The result is forwardable to the infer endpoint as an attachment (Blob->dataUrl).
    const asAtt = await storedToAttachment(media[0])
    expect(asAtt.dataUrl.startsWith('data:')).toBe(true)
    await expect(currentWorkingImage(aid, cid)).resolves.toEqual(
      expect.objectContaining({ source: 'edited' }),
    )
  })

  it('forwarding is explicit — a plain query with no images returns nothing', async () => {
    const aid = 'acct-1'
    const cid = await seedConv(aid)
    await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(1), name: 'x.png', mime: 'image/png', source: 'upload',
    })
    // A non-image, non-edit question won't drag in an unrelated screenshot.
    const { media } = await selectMediaForTurn(aid, cid, 'What is 2+2?', [])
    expect(media.length).toBe(0)
  })

  it('a conversational edit that references the image forwards it', async () => {
    const aid = 'acct-1'
    const cid = await seedConv(aid)
    const orig = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(1), name: 'dog.png', mime: 'image/png', source: 'generated',
    })
    void orig
    // The reported bug: "give him a red collar" lost the image reference and
    // regenerated. It references "him" and is a single-chain edit → must forward.
    const { media } = await selectMediaForTurn(aid, cid, 'can you give him a red collar', [])
    expect(media.length).toBe(1)
  })

  it('ambiguity: several unrelated images and an edit-style request asks which one', async () => {
    const aid = 'acct-1'
    const cid = await seedConv(aid)
    for (const label of ['red.png', 'blue.png']) {
      await saveMediaContext(aid, cid, undefined, {
        blob: pngBlob(7), name: label, mime: 'image/png', source: 'upload',
      })
    }
    const { media, ambiguous, candidates } = await selectMediaForTurn(aid, cid, 'make it darker', [])
    expect(ambiguous).toBe(true)
    expect(media.length).toBe(0)
    expect(candidates?.length).toBe(2)
  })

  it('another account can never see a user media', async () => {
    const aid = 'acct-A'
    const other = 'acct-B'
    const cid = await seedConv(aid)
    const id = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(9), name: 'secret.png', mime: 'image/png', source: 'upload',
    })
    // Other account, same conversation id -> empty.
    await expect(att.getAttachment(other, id)).resolves.toBeUndefined()
    const { media } = await selectMediaForTurn(other, cid, 'make it darker', [])
    expect(media.length).toBe(0)
  })

  it('an explicit referenced image is forwarded even if it is not the newest', async () => {
    // If the user picks an earlier version explicitly, use it (not the latest).
    const aid = 'acct-1'
    const cid = await seedConv(aid)
    const orig = await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(1), name: 'orig.png', mime: 'image/png', source: 'upload',
    })
    await saveMediaContext(aid, cid, undefined, {
      blob: pngBlob(2), name: 'latest.png', mime: 'image/png', source: 'edited', parentMediaId: orig,
    })
    const { media } = await selectMediaForTurn(aid, cid, 'edit this', [orig])
    expect(media[0].id).toBe(orig) // explicit ref wins over "newest"
    void msgs
  })
})