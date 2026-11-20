import { SingAIMark } from '../components/SingAILogo'

function Page({ title, updated, children }: { title: string; updated: string; children: React.ReactNode }) {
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
        <p className="mt-1 text-xs text-ink-400">Last updated: {updated}</p>
        <div className="prose-sm mt-6 space-y-4 text-sm leading-relaxed text-ink-700">
          {children}
        </div>
      </main>
      <footer className="border-t border-surface-2 px-6 py-4 text-center text-xs text-ink-400">
        Sing AI · One assistant. Many capabilities. · by Sing Developments
      </footer>
    </div>
  )
}

export function TermsPage() {
  return (
    <Page title="Terms of Service" updated="2026-11-15">
      <p>
        By using Sing AI, you agree to these terms. Sing AI is provided "as is" by Sing
        Developments for the people who use it. Use the service responsibly and lawfully.
      </p>
      <h2 className="text-base font-semibold text-ink-900">Your account</h2>
      <p>
        You are responsible for keeping your sign-in credentials safe and for the activity
        under your account. Do not share your password. Notify us if you suspect any
        unauthorized use.
      </p>
      <h2 className="text-base font-semibold text-ink-900">Acceptable use</h2>
      <p>
        You agree not to misuse the service, attempt to gain unauthorized access, disrupt
        others' use, or use it for unlawful activity. We may suspend accounts that violate
        these terms.
      </p>
      <h2 className="text-base font-semibold text-ink-900">Content & AI output</h2>
      <p>
        You are responsible for the content you share. AI-generated responses can be wrong,
        incomplete, or otherwise inaccurate — always check important information. Generated
        output belongs to you for your own use, but we do not guarantee its correctness,
        availability, or that it is free of errors or third-party claims.
      </p>
      <h2 className="text-base font-semibold text-ink-900">No warranty & limitation of liability</h2>
      <p>
        The service is provided without warranties of any kind. To the maximum extent
        permitted by law, Sing Developments is not liable for any indirect, incidental, or
        consequential damages arising from your use of the service.
      </p>
      <h2 className="text-base font-semibold text-ink-900">Changes</h2>
      <p>
        We may update these terms from time to time. Continued use after changes means you
        accept the updated terms.
      </p>
    </Page>
  )
}