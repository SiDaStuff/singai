import { expect, it, vi } from 'vitest'
import { inWorkspace, selectWorkspace } from '../../../../workspace/src/lib/projectScope'

it('serializes native folder changes with pending operations and checks the captured scope before entry', async () => {
  await selectWorkspace(async () => ({ name: 'First', path: '/first' }))
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  const work = inWorkspace('/first', () => true, () => done)
  const selectNext = vi.fn(async () => ({ name: 'Second', path: '/second' }))
  const changed = selectWorkspace(selectNext)
  await Promise.resolve()
  expect(selectNext).not.toHaveBeenCalled()
  release()
  await work
  await changed
  const action = vi.fn(async () => 'ok')
  await expect(inWorkspace('/first', () => true, action)).rejects.toThrow(/no longer open/)
  await expect(inWorkspace('/second', () => false, action)).rejects.toThrow(/no longer open/)
  await expect(inWorkspace(undefined, () => true, action)).rejects.toThrow(/no longer open/)
  await expect(inWorkspace('/second', () => true, action)).resolves.toBe('ok')
  expect(action).toHaveBeenCalledOnce()
})
