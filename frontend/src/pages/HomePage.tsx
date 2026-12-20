// About page (`#/home`): a simple, public page about the Sing AI product.
//
// No auth, no local-data reads, no logged-in state — the same class of page as
// Terms/Privacy. It describes what Sing AI is and links to the app.
import { SingAIMark } from '../components/SingAILogo'

export function HomePage() {
  return (
    <div className="min-h-full bg-surface-0">
      <header className="border-b border-surface-2/70 px-6 py-4 backdrop-blur-xl">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <SingAIMark size={26} variant="idle" />
          <div className="flex-1">
            <div className="text-sm font-semibold text-ink-900">Sing AI</div>
            <div className="text-xs text-ink-400">One assistant. Many capabilities.</div>
          </div>
          <div className="flex items-center gap-3">
            <a href="#/download" className="text-sm font-medium text-ink-600 transition-colors hover:text-ink-900">
              Download app
            </a>
            <a href="#/login" className="text-sm font-medium text-ink-600 transition-colors hover:text-ink-900">
              Sign in
            </a>
            <a
              href="#/register"
              className="rounded-lg bg-brand-600 px-3.5 py-1.5 text-sm font-medium text-white transition-colors hover:bg-brand-500"
            >
              Get started
            </a>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-6 py-10 sm:py-16">
        <div className="relative overflow-hidden rounded-[2rem] border border-surface-2 bg-gradient-to-br from-surface-1 via-surface-0 to-brand-500/10 px-6 py-12 text-center shadow-sm sm:px-12 sm:py-20">
          <div className="pointer-events-none absolute -right-16 -top-24 h-72 w-72 rounded-full bg-brand-500/10 blur-3xl" />
          <div className="relative flex flex-col items-center">
          <SingAIMark size={68} variant="hover" />
          <p className="mt-7 text-xs font-semibold uppercase tracking-[0.24em] text-brand-600">A clearer way to get things done</p>
          <h1 className="mt-3 text-4xl font-semibold tracking-tight text-ink-900 sm:text-6xl">Meet your AI workspace.</h1>
          <p className="mt-5 max-w-2xl text-base leading-relaxed text-ink-500 sm:text-lg">
            Think, write, build, and explore with one assistant that brings your models, tools, and files together.
          </p>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <a
              href="#/login"
              className="inline-flex items-center rounded-xl bg-brand-600 px-5 py-2.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-brand-500"
            >
              Sign in
            </a>
            <a
              href="#/register"
              className="inline-flex items-center rounded-xl border border-surface-3 bg-surface-1 px-5 py-2.5 text-sm font-medium text-ink-800 transition-colors hover:bg-surface-2"
            >
              Create account
            </a>
          </div>
          </div>
        </div>

        <section className="mt-8 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-surface-2 bg-surface-1 p-5">
            <div className="text-sm font-semibold text-ink-900">Automatic model routing</div>
            <p className="mt-1.5 text-[13px] leading-relaxed text-ink-500">
              Auto mode picks the best available model for each request — effort,
              modality and context-size aware — with silent failover when a model
              is unavailable.
            </p>
          </div>
          <div className="rounded-xl border border-surface-2 bg-surface-1 p-5">
            <div className="text-sm font-semibold text-ink-900">Built-in tools</div>
            <p className="mt-1.5 text-[13px] leading-relaxed text-ink-500">
              Web search, calculator, unit and date conversion, weather, file
              analysis, image generation and editing, and a persistent document
              workspace.
            </p>
          </div>
          <div className="rounded-xl border border-surface-2 bg-surface-1 p-5">
            <div className="text-sm font-semibold text-ink-900">Local-first storage</div>
            <p className="mt-1.5 text-[13px] leading-relaxed text-ink-500">
              Your conversations, attachments and memories stay in this browser.
              Only the current turn is sent to generate a response.
            </p>
          </div>
        </section>

        <section className="mt-10 space-y-3 text-sm leading-relaxed text-ink-700">
          <h2 className="text-base font-semibold text-ink-900">About Sing AI</h2>
          <p>
            Sing AI is a private, multi-model chat app by Sing Developments. It routes
            requests across multiple inference providers and models, and every account
            can choose how the assistant talks and works — from fast, direct answers to
            thorough multi-stage task execution.
          </p>
          <p>
            The assistant is honest about what it has done: it uses tools instead of
            guessing, plans before long work, and never claims to have run something it
            did not actually run.
          </p>
        </section>

        <section className="mt-10 flex flex-wrap gap-4 text-sm">
          <a href="#/terms" className="text-brand-600 hover:underline">Terms of Service</a>
          <a href="#/privacy" className="text-brand-600 hover:underline">Privacy Policy</a>
        </section>
      </main>
      <footer className="border-t border-surface-2 px-6 py-4 text-center text-xs text-ink-400">
        Sing AI · One assistant. Many capabilities. · by Sing Developments
      </footer>
    </div>
  )
}
