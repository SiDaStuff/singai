import { createContext, useContext, useState } from 'react'

// A row can move into a group while it is open. Remember explicit choices by
// activity id for this one turn, independent of the current nesting depth.
export function useActivityChoices() {
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  return {
    choices,
    choose: (id: string, value: boolean) => setChoices(previous => new Map(previous).set(id, value)),
  }
}
export const ActivityChoices = createContext<ReturnType<typeof useActivityChoices> | null>(null)
export function useDisclosure(id: string, initial: boolean) {
  const state = useContext(ActivityChoices)
  const [local, setLocal] = useState<boolean | undefined>()
  const manual = state?.choices.get(id) ?? local
  const open = manual ?? initial
  return { open, manual, toggle: () => state ? state.choose(id, !open) : setLocal(!open) }
}
