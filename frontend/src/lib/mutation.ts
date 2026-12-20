import { useCallback, useRef, useState } from 'react'
import { useToast } from './toast'
import { ApiError } from './apiCore'

/** Extract a safe, user-displayable message from any thrown value. */
export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message
  if (e instanceof Error) return e.message
  return String(e)
}

export interface MutationOptions<TArgs extends unknown[], TData> {
  /** Runs after the mutation succeeds. Use it to update state / refetch. */
  onSuccess?: (data: TData, args: TArgs) => void | Promise<void>
  /** Runs after any completion (success or failure). */
  onSettled?: (args: TArgs) => void | Promise<void>
  /** Override / silence the success toast (e.g. an inline success notice). */
  successMessage?: string | false
}

export type Mutation<TArgs extends unknown[] = unknown[]> = (...args: TArgs) => Promise<boolean>

/**
 * A consistent mutation lifecycle: loading guard (no duplicate submissions),
 * success (state update + toast), failure (safe error toast + reset), and a
 * `finally` that always clears the loading flag.
 *
 * Never treats an HTTP 4xx/5xx as success, never swallows errors, and signals
 * upfront to a server only after it confirms success.
 *
 * Returns `[run, pending]` where `run` resolves to `true` on success and
 * `false` on failure (so callers can react without swallowing the toast).
 */
export function useMutation<TArgs extends unknown[] = unknown[], TData = unknown>(
  fn: (...args: TArgs) => Promise<TData>,
  opts: MutationOptions<TArgs, TData> = {},
): [(...args: TArgs) => Promise<boolean>, boolean] {
  const [pending, setPending] = useState(false)
  const inflight = useRef(false)
  const toast = useToast()
  const { onSuccess, onSettled, successMessage } = opts

  const run = useCallback(
    async (...args: TArgs): Promise<boolean> => {
      if (inflight.current) return false // prevent duplicate submissions
      inflight.current = true
      setPending(true)
      try {
        const data = await fn(...args)
        if (successMessage !== false) {
          toast.success(successMessage ?? 'Done')
        }
        if (onSuccess) await onSuccess(data, args)
        return true
      } catch (e) {
        toast.error(errorMessage(e))
        return false
      } finally {
        inflight.current = false
        setPending(false)
        if (onSettled) void onSettled(args)
      }
    },
    [fn, onSuccess, onSettled, successMessage, toast],
  )

  return [run, pending]
}