import { ArrowRight, CircleHelp, Check } from 'lucide-react'
import { useState } from 'react'

export interface AskUserPanelQuestion {
  pendingId: string
  question: string
  options: string[]
  allowFreeText: boolean
}

interface AskUserPanelProps {
  question: AskUserPanelQuestion
  onAnswer: (answer: string | null) => void
}

/** A focused decision surface for ask_user pauses. Kept outside the transcript so
 * the question reads as an active next step instead of another chat bubble. */
export function AskUserPanel({ question, onAnswer }: AskUserPanelProps) {
  const [answer, setAnswer] = useState('')
  const submit = () => {
    const value = answer.trim()
    if (!value) return
    onAnswer(value)
  }
  return (
    <section
      className="mx-auto w-full max-w-3xl px-4 pb-2 lg:px-6"
      aria-label="Question from Sing AI"
      data-testid="ask-user-panel"
    >
      <div className="overflow-hidden rounded-2xl border border-brand-500/25 bg-surface-1 shadow-sm ring-1 ring-brand-500/10">
        <div className="flex items-start gap-3 border-b border-surface-2 px-4 py-3">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-brand-500/12 text-brand-600">
            <CircleHelp size={17} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-brand-600">Question</div>
            <p className="mt-1 text-[15px] leading-6 text-ink-900">{question.question}</p>
          </div>
          <button
            type="button"
            onClick={() => onAnswer(null)}
            className="-my-1.5 shrink-0 rounded-lg px-3 py-2 text-sm font-medium text-ink-600 hover:bg-surface-2 hover:text-ink-900 focus-visible:ring-2 focus-visible:ring-brand-500"
          >
            Skip
          </button>
        </div>
        {question.options.length > 0 && (
          <div className="grid gap-2 px-4 py-3 sm:grid-cols-2">
            {question.options.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => onAnswer(option)}
                className="group flex min-h-11 items-center justify-between gap-3 rounded-xl border border-surface-3 bg-surface-0 px-3.5 py-2.5 text-left text-sm font-medium text-ink-800 transition hover:border-brand-400 hover:bg-brand-500/6"
              >
                <span className="min-w-0 truncate">{option}</span>
                <ArrowRight size={15} className="shrink-0 text-ink-400 transition group-hover:translate-x-0.5 group-hover:text-brand-600" />
              </button>
            ))}
          </div>
        )}
        {question.allowFreeText && (
          <div className="flex gap-2 border-t border-surface-2 px-4 py-3">
            <input
              value={answer}
              onChange={(event) => setAnswer(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit() }}
              placeholder="Write your answer"
              aria-label="Answer the question"
              className="min-w-0 flex-1 rounded-xl border border-surface-3 bg-surface-0 px-3.5 py-2.5 text-sm text-ink-900 outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-500/10"
            />
            <button
              type="button"
              onClick={submit}
              disabled={!answer.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-brand-600 px-3.5 py-2.5 text-sm font-medium text-white transition hover:bg-brand-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Check size={14} />
              Confirm
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
