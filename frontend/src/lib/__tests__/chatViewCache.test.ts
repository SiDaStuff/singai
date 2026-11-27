// Unit tests for the chat-view LRU cache (in-memory, no network/IndexedDB).
import { describe, it, expect } from 'vitest'
import { ViewCache } from '../chatViewCache'

describe('ViewCache LRU', () => {
  it('stores and retrieves a list keyed by account + conversation', () => {
    const c = new ViewCache<string>()
    c.set('acct-1', 'conv-a', ['m1', 'm2'])
    expect(c.get('acct-1', 'conv-a')).toEqual(['m1', 'm2'])
    // Different account does not see it.
    expect(c.get('acct-2', 'conv-a')).toBeNull()
  })

  it('returns null on a miss', () => {
    const c = new ViewCache<number>()
    expect(c.get('a', 'missing')).toBeNull()
  })

  it('evicts the least-recently-used entry over the list cap', () => {
    const c = new ViewCache<number>({ maxLists: 2 })
    c.set('a', 'one', [1])
    c.set('a', 'two', [2])
    // Touch 'one' so 'two' becomes LRU.
    c.get('a', 'one')
    c.set('a', 'three', [3])
    expect(c.get('a', 'one')).toEqual([1]) // still cached (was MRU)
    expect(c.get('a', 'two')).toBeNull() // evicted
    expect(c.get('a', 'three')).toEqual([3])
  })

  it('overwrite replaces the stored list', () => {
    const c = new ViewCache<string>()
    c.set('a', 'conv', ['old'])
    c.set('a', 'conv', ['new'])
    expect(c.get('a', 'conv')).toEqual(['new'])
  })

  it('invalidate removes one conversation; clear all / per-account', () => {
    const c = new ViewCache<number>()
    c.set('a', 'x', [1])
    c.set('a', 'y', [2])
    c.set('b', 'x', [3])
    c.invalidate('a', 'x')
    expect(c.get('a', 'x')).toBeNull()
    expect(c.get('a', 'y')).toEqual([2])
    c.clear('a')
    expect(c.get('a', 'y')).toBeNull()
    expect(c.get('b', 'x')).toEqual([3])
    c.clear()
    expect(c.get('b', 'x')).toBeNull()
  })

  it('trims an oversized list to a recent window', () => {
    const c = new ViewCache<number>({ maxMessages: 5 })
    c.set('a', 'big', [1, 2, 3, 4, 5, 6, 7, 8])
    expect(c.get('a', 'big')).toEqual([4, 5, 6, 7, 8])
  })
})