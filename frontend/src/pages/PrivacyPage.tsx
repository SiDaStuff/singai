import { SingAIMark } from '../components/SingAILogo'

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-h-full bg-surface-0">
      <header className="border-b border-surface-2 px-6 py-4">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <SingAIMark size={26} variant="idle" />
          <div className="flex-1">
            <div className="text-sm font-semibold text-ink-900">Sing AI</div>
            <div className="text-xs text-ink-400">One assistant. Many capabilities.</div>
          </div>
          <a href="#/" className="text-sm text-brand-500 hover:underline">
            Back to chat
          </a>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-6 py-8">
        <h1 className="text-2xl font-semibold text-ink-900">{title}</h1>
        <div className="mt-6 space-y-4 text-sm leading-relaxed text-ink-700">{children}</div>
      </main>
      <footer className="border-t border-surface-2 px-6 py-4 text-center text-xs text-ink-400">
        Sing AI · One assistant. Many capabilities. · by Sing Developments
      </footer>
    </div>
  )
}

export function PrivacyPage() {
  return (
    <Shell title="Privacy Policy">
      <section>
        <h2 className="text-base font-semibold text-ink-900">What we collect</h2>
        <p>
          We store the data needed to run your account and conversations: your email, a
          username, passwords (stored as a one-way hash, never in plain text), and your chat
          history (messages, titles, timestamps). We also keep basic usage and audit records
          for operation and security.
        </p>
      </section>
      <section>
        <h2 className="text-base font-semibold text-ink-900">Uploaded files and generated media</h2>
        <p>
          By default, Sing AI does not permanently store the binary content of uploaded
          images/files or generated images. Uploads are held in memory for the request they
          are used in and are not written to the database or disk. Generated images are
          returned to you for the session and are not saved by Sing AI. Old attachments are
          not downloadable after their message; re-upload the file to use it again.
        </p>
      </section>
      <section>
        <h2 className="text-base font-semibold text-ink-900">Third-party providers</h2>
        <p>
          To generate responses and images, selected parts of your request (e.g. your message
          and prompts) are sent to the AI provider you use. Their separate privacy policies
          and data-retention practices apply to those transmissions. We do not sell your data.
        </p>
      </section>
      <section>
        <h2 className="text-base font-semibold text-ink-900">Security</h2>
        <p>
          Credentials used to call providers are kept server-side and are never exposed to
          the frontend or included in logs. Passwords are hashed.
        </p>
      </section>
      <section>
        <h2 className="text-base font-semibold text-ink-900">Your choices</h2>
        <p>
          You can delete individual conversations at any time. Contact an administrator to
          delete your account and its data.
        </p>
      </section>
      <section>
        <h2 className="text-base font-semibold text-ink-900">Contact</h2>
        <p>
          Questions about this policy: reach out to an administrator of your Sing AI
          instance. Last updated: 2026-11-15.
        </p>
      </section>
    </Shell>
  )
}