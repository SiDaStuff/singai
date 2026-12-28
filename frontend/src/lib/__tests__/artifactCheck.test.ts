// Unit tests for the artifact-quality checker: it must flag HTML that a real
// agent authored but that would hide content or break in the script-disabled
// preview (the demonstrated "Miriams Bees" failure), and stay quiet on clean or
// progressively-enhanced pages. Pure + deterministic (no DOM).
import { describe, it, expect } from 'vitest'
import { checkArtifact } from '../artifactCheck'

describe('checkArtifact (script-disabled preview verification)', () => {
  it('passes a clean static HTML page (no scripts, content visible)', () => {
    const html = '<!DOCTYPE html><html><body><h1>Hi</h1><p>All static content.</p></body></html>'
    const r = checkArtifact('html', html)
    expect(r.hasScripts).toBe(false)
    expect(r.warning).toBeUndefined()
  })

  it('flags content hidden by a JS-only scroll-reveal (the Miriams failure mode)', () => {
    // .reveal starts opacity:0; IntersectionObserver adds .show. In the sandboxed
    // (script-disabled) preview these stay invisible.
    const html = `<!DOCTYPE html><html><head><style>
      .reveal{opacity:0;transform:translateY(28px)}
      .reveal.show{opacity:1;transform:none}
    </style></head><body>
      <div class="reveal">Story</div>
      <div class="reveal">Card A</div>
      <div class="reveal">Card B</div>
      <script>
        const io = new IntersectionObserver(es=>es.forEach(e=>e.isIntersecting&&e.target.classList.add('show')),{});
        document.querySelectorAll('.reveal').forEach(el=>io.observe(el));
      </script>
    </body></html>`
    const r = checkArtifact('html', html)
    expect(r.hasScripts).toBe(true)
    expect(r.warning).toBeDefined()
    expect(r.warning).toMatch(/3 block/)
    expect(r.warning).toMatch(/invisible/i)
  })

  it('flags scripts that inject visible text (e.g. the year) which render blank without JS', () => {
    const html = `<!DOCTYPE html><html><body>
      <p>Footer</p><span id="year"></span>
      <script>document.getElementById('year').textContent = new Date().getFullYear();</script>
    </body></html>`
    const r = checkArtifact('html', html)
    expect(r.warning).toBeDefined()
    expect(r.warning).toMatch(/inject/i)
  })

  it('allows sibling styles and JavaScript in multi-file previews', () => {
    expect(checkArtifact('html', '<link rel="stylesheet" href="style.css"><script src="app.js"></script>').warning).toBeUndefined()
  })

  it('parses script end-tag whitespace and ignores script-looking comments', () => {
    expect(checkArtifact('html', '<script data-value=">">x.textContent = "value";</script >').warning).toMatch(/inject/i)
    expect(checkArtifact('html', '<!-- <script>x.textContent = "value";</script> -->').warning).toBeUndefined()
    expect(checkArtifact('html', '<script>window.__artifactExecuted = true; x.textContent = "value";</script>').warning).toMatch(/inject/i)
    expect((window as unknown as Record<string, unknown>).__artifactExecuted).toBeUndefined()
  })

  it('flags unbalanced container tags', () => {
    const html = '<!DOCTYPE html><html><body><section><h1>X</h1></body></html>'
    const r = checkArtifact('html', html)
    expect(r.warning).toBeDefined()
    expect(r.warning).toMatch(/<section>/i)
  })

  it('reports combined findings (hidden blocks + injected text)', () => {
    const html = `<!DOCTYPE html><html><head><style>.reveal{opacity:0}.reveal.show{opacity:1}</style></head>
      <body><div class="reveal">A</div>
      <script>document.getElementById('y').textContent='z';const io=new IntersectionObserver(e=>e.forEach(x=>x.isIntersecting&&x.target.classList.add('show')),{});</script>
    </body></html>`
    const r = checkArtifact('html', html)
    expect(r.warning).toBeDefined()
    expect(r.warning).toMatch(/hidden|invisible/i)
    expect(r.warning).toMatch(/inject/i)
  })

  it('stays quiet on a progressively-enhanced page that is visible by default with a no-JS fallback', () => {
    // Visible by default; JS only adds a subtle entrance; a noscript keeps it
    // visible if scripts are blocked.
    const html = `<!DOCTYPE html><html><head><style>
      .card{opacity:1;transition:opacity .5s}
      .card.revealed{opacity:0}
    </style></head><body>
      <noscript><style>*{opacity:1!important}</style></noscript>
      <div class="card">Visible without JS</div>
      <script>/* optional enhancement only */</script>
    </body></html>`
    const r = checkArtifact('html', html)
    expect(r.warning).toBeUndefined()
  })

  it('ignores non-HTML kinds and empty/truncated pages', () => {
    expect(checkArtifact('text', '<div class="reveal"></div>').warning).toBeUndefined()
    expect(checkArtifact('html', '').warning).toBeUndefined()
  })

  it('bounds the warning length', () => {
    const html = `<style>.reveal{opacity:0}${''.repeat(0)}</style><body>` +
      Array.from({ length: 40 }, () => '<div class="reveal">x</div>').join('') +
      '<script>const io=new IntersectionObserver(e=>e.forEach(x=>x.isIntersecting&&x.target.classList.add("show")),{})</script>'
    const r = checkArtifact('html', html)
    expect(r.warning?.length ?? 0).toBeLessThanOrEqual(1000)
  })
})