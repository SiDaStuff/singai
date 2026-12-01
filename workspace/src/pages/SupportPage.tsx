// Support page: a searchable FAQ plus a support form that goes straight to the
// admins' inbox (POST /api/support). Rate-limited server-side; length-capped.
import { useEffect, useState } from 'react'
import { ChevronDown, ChevronUp, Send } from 'lucide-react'
import { supportApi, type SupportMessage } from '../lib/api'
import { errorMessage } from '../lib/mutation'
import { useToast } from '../lib/toast'
import { LegalShell } from '../components/LegalShell'

/** Frequently asked questions. Kept short and honest — links go to in-app
 *  routes where one exists. */
const FAQ: Array<{ q: string; a: string }> = [
  {
    q: 'Where are my conversations stored?',
    a: 'On your device, in your browser/app storage. Sing AI is local-first: chats, images and files stay with you and are never persisted on the server. Clearing the app data deletes them permanently, so export anything important from Settings first.',
  },
  {
    q: 'How do credits work?',
    a: 'Each response reserves credits based on the model and effort you picked; unused reservation is released when the request fails. Your remaining balance is shown in Settings → Usage. Admins grant credits to accounts.',
  },
  {
    q: 'Why did my image generation fail?',
    a: 'Image generation needs an admin-configured image model for your account, and providers occasionally reject a prompt or run out of capacity. Try again once; if it keeps failing, send us a support message with what you asked for.',
  },
  {
    q: 'Which model should I pick?',
    a: 'Auto picks the best available model for each turn. Fast models answer quicker; stronger models reason better on hard tasks. You can also raise the effort level (Low/Medium/High/Ultra) for harder questions.',
  },
  {
    q: 'Can I use my microphone to talk instead of typing?',
    a: 'Yes — press the mic button next to the plus button, allow microphone access, record, and press stop. Your speech is transcribed to text and placed in the message box so you can edit it before sending.',
  },
  {
    q: 'Is my data used to train models?',
    a: 'No. Conversations stay on your device. Requests are forwarded to the model provider to generate a response and are not stored by Sing AI.',
  },
  {
    q: 'How do I report a bug or request a feature?',
    a: 'Use the form on this page — messages go directly to the admin inbox and you will see the status of your reports below.',
  },
]

export function SupportPage() {
  const toast = useToast()
  const [open, setOpen] = useState<number | null>(0)
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [sending, setSending] = useState(false)
  const [mine, setMine] = useState<SupportMessage[]>([])

  const refresh = () => {
    supportApi
      .mine()
      .then((r) => setMine(r.messages ?? []))
      .catch(() => undefined)
  }
  useEffect(refresh, [])

  const submit = async () => {
    if (!subject.trim() || !body.trim() || sending) return
    setSending(true)
    try {
      await supportApi.submit(subject.trim(), body.trim())
      toast.success('Message sent to the admins.')
      setSubject('')
      setBody('')
      refresh()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setSending(false)
    }
  }

  return (
    <LegalShell title="Support" updated="2026-12-01">
      <div className="flex flex-col gap-6" data-testid="support-page">
        <section aria-label="Frequently asked questions" className="flex flex-col gap-1.5">
          <h2 className="text-sm font-semibold text-ink-700">Frequently asked questions</h2>
          {FAQ.map((item, i) => (
            <div key={i} className="rounded-xl border border-surface-3 bg-surface-0">
              <button
                type="button"
                onClick={() => setOpen(open === i ? null : i)}
                aria-expanded={open === i}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[13px] font-medium text-ink-800"
                data-testid={`faq-q-${i}`}
              >
                {item.q}
                {open === i ? <ChevronUp size={14} className="shrink-0 text-ink-400" /> : <ChevronDown size={14} className="shrink-0 text-ink-400" />}
              </button>
              {open === i && (
                <p className="border-t border-surface-2 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-600" data-testid={`faq-a-${i}`}>
                  {item.a}
                </p>
              )}
            </div>
          ))}
        </section>

        <section aria-label="Contact support" className="rounded-xl border border-surface-3 bg-surface-0 p-4">
          <h2 className="text-sm font-semibold text-ink-700">Send a message to the admins</h2>
          <p className="mt-1 text-[12px] text-ink-500">
            Questions, bug reports and feature requests all land in the same inbox. Please keep messages concise.
          </p>
          <div className="mt-3 flex flex-col gap-2">
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Subject (e.g. Image generation keeps failing)"
              maxLength={200}
              className="w-full rounded-lg border border-surface-3 bg-surface-1 px-3 py-2 text-[13px] text-ink-900 outline-none focus:border-brand-400"
              data-testid="support-subject"
            />
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Describe the problem or idea…"
              rows={5}
              maxLength={8000}
              className="w-full resize-y rounded-lg border border-surface-3 bg-surface-1 px-3 py-2 text-[13px] text-ink-900 outline-none focus:border-brand-400"
              data-testid="support-body"
            />
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-ink-400">{body.length}/8000</span>
              <button
                type="button"
                onClick={() => void submit()}
                disabled={sending || !subject.trim() || !body.trim()}
                className="inline-flex items-center gap-1.5 rounded-full bg-brand-600 px-4 py-1.5 text-[12.5px] font-medium text-white transition-colors hover:bg-brand-500 disabled:opacity-50"
                data-testid="support-send"
              >
                <Send size={13} />
                {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
          </div>
        </section>

        {mine.length > 0 && (
          <section aria-label="Your support messages" className="flex flex-col gap-1.5">
            <h2 className="text-sm font-semibold text-ink-700">Your messages</h2>
            {mine.map((m) => (
              <div key={m.id} className="rounded-xl border border-surface-3 bg-surface-0 px-3.5 py-2.5" data-testid={`support-msg-${m.id}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-medium text-ink-800">{m.subject}</span>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                      m.status === 'open'
                        ? 'bg-amber-500/15 text-amber-600'
                        : m.status === 'resolved'
                          ? 'bg-emerald-500/15 text-emerald-600'
                          : 'bg-surface-3 text-ink-500'
                    }`}
                  >
                    {m.status}
                  </span>
                </div>
                <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[12px] leading-relaxed text-ink-500">{m.body}</p>
                {m.admin_note && (
                  <p className="mt-1.5 rounded-lg bg-surface-2 px-2.5 py-1.5 text-[12px] text-ink-700">
                    <span className="font-semibold">Admin:</span> {m.admin_note}
                  </p>
                )}
              </div>
            ))}
          </section>
        )}
      </div>
    </LegalShell>
  )
}
