import { AppLink } from '../components/AppLink'
import { useState } from 'react'
import { ArrowRight, Download, Globe, ListChecks, Pencil } from 'lucide-react'
import { SingAIMark } from '../components/SingAILogo'
import { AlpineScene } from '../components/AlpineScene'
import { useAuth } from '../lib/auth'
import './welcome.css'

const demos = [
  { label: 'Build', icon: Globe, prompt: 'Make a homepage for my hiking journal.' },
  { label: 'Write', icon: Pencil, prompt: 'Write a short opening for my trip journal.' },
  { label: 'Plan', icon: ListChecks, prompt: 'Help me plan a quiet weekend in the Alps.' },
]

function Example() {
  const [example, setExample] = useState(0)
  return (
    <section className="welcome-demo" aria-label="Examples of what Sing AI can do">
      <div className="welcome-tabs" role="group" aria-label="Choose an example">
        {demos.map(({ label, icon: Icon }, i) => (
          <button key={label} type="button" aria-pressed={example === i} onClick={() => setExample(i)}><Icon size={15} />{label}</button>
        ))}
      </div>
      <div className="welcome-example" aria-live="polite" aria-atomic="true">
        <div className="welcome-question">{demos[example].prompt}</div>
        <div className="welcome-byline"><SingAIMark size={25} />Sing AI</div>
        <div key={example} className="welcome-output">
          {example === 0 ? <>
            <div className="welcome-browser"><i /><i /><i /><span>alpine-journal.html</span></div>
            <div className="welcome-site"><AlpineScene />
              <div className="welcome-mast"><span>△ &nbsp;Alpine Journal</span><span>Stories &nbsp; &nbsp; About</span></div>
              <div className="welcome-cover"><small>FIELD NOTES &nbsp; / &nbsp; 01</small><span>A weekend<br />in the Alps</span></div>
            </div>
          </> : example === 1 ? <article className="welcome-draft">
            <small>TRAVEL JOURNAL</small><h2>Before the valley woke</h2>
            <p>At six, the lake was still enough to hold a second sky. We took our coffee down to the shore and watched the first light touch the ridge.</p>
          </article> : <article className="welcome-draft">
            <small>WEEKEND PLAN</small><h2>Two days by the lake</h2>
            <p><b>Saturday</b> Walk the lakeside trail, pack a picnic and leave the afternoon open.</p>
            <p><b>Sunday</b> Catch sunrise on the shore, then take the late train home.</p>
          </article>}
        </div>
      </div>
    </section>
  )
}

export function HomePage() {
  const { user } = useAuth()
  return (
    <div className="welcome-page">
      <header className="welcome-bar">
        <AppLink className="welcome-logo" href="/"><SingAIMark size={35} />Sing AI</AppLink>
        <nav aria-label="Main">
          <AppLink href="/download" className="welcome-download"><Download size={15} />Download</AppLink>
          <AppLink href={user ? '/chat' : '/login'} className="welcome-outline">{user ? 'Open chat' : 'Sign in'}</AppLink>
        </nav>
      </header>
      <main className="welcome-hero">
        <div className="welcome-message">
          <h1>What will you<br /><em>make today?</em></h1>
          <p>Turn a rough idea into a first draft, a clear plan, or a working website. Build it with Sing AI, one conversation at a time.</p>
          <div className="welcome-actions">
            <AppLink href="/starting" className="welcome-primary">{user ? 'Open setup' : 'Get started'} <ArrowRight size={18} /></AppLink>
            {(!user || user.role === 'guest') && <AppLink className="welcome-link" href="/register">Create account</AppLink>}
          </div>
          {!user && <small>No account needed to try Sing AI.</small>}
        </div>
        <Example />
      </main>
      <footer className="welcome-footer">
        <span>© Sing Developments</span><nav aria-label="Resources">
          <AppLink href="/download" className="welcome-mobile-download">Download</AppLink>
          <AppLink href="/support">Support</AppLink><AppLink href="/privacy">Privacy</AppLink><AppLink href="/terms">Terms</AppLink>
        </nav>
      </footer>
    </div>
  )
}
