import { describe, expect, it } from 'vitest'
import { binarySource, artifactTitle, isWebsite, previewSectionLinks, artifactsByTurn, watchArtifactWrites, withLocalAssets } from '../artifactPreview'

const site = { accountId: 'a', conversationId: 'c', id: '1', name: 'folder/my-site.html', kind: 'html', content: '<title>Miriams Bees &amp; Co.</title><main>Hello</main>', createdAt: 14, updatedAt: 21 }

describe('isolated website preview', () => {
  it('opens Python-generated files through the shared artifact workflow', () => {
    const watch = watchArtifactWrites(10)
    expect(watch({ name: 'run_python', id: 'python', status: 'start' })).toBeUndefined()
    const resolve = watch({ name: 'run_python', id: 'python', status: 'success' })
    expect(resolve?.([{ ...site, name: 'edited.mp3', kind: 'mp3' }])?.name).toBe('edited.mp3')
    expect(resolve?.([site])).toBeUndefined()
  })
  it('resolves only local assets and leaves original markup and script strings unchanged', () => {
    const raw = `<script>let t = '<script src="main.js">'</script><!--<script src="main.js"></script>--><script src="//example.org/main.js"></script>`
    const html = `<script defer src='./main.js?version=5'></script><link rel="stylesheet" href="../css/site.css#link">`
    const assets = [
      { name: 'folder/main.js', kind: 'javascript', content: 'if (1 < 2) {\r\n\tconsole.log("a")\n}' },
      { name: 'css/site.css', kind: 'css', content: 'p{ color: #abc }' },
    ]
    const output = withLocalAssets(html + raw, site.name, assets)
    expect(output).toBe(`<script defer src="data:text/javascript;charset=utf-8,${encodeURIComponent(assets[0].content)}"></script><link rel="stylesheet" href="data:text/css;charset=utf-8,${encodeURIComponent(assets[1].content)}">` + raw)
    expect(withLocalAssets(html, site.name, [])).toBe(html)
  })
  it('only rewrites href on links to sections in the same file', () => {
    const html = `<a href="#our-honey">Our Honey</a><A title="a > b" HREF = './my-site.html#order' target=_top>Order</A><area href=#more><a href="#a%20b">A B</a>`
    const output = previewSectionLinks(html, site.name)
    expect(output.match(/about:srcdoc#/g)).toHaveLength(4)
    expect(output).toContain('"about:srcdoc#our-honey"')
    expect(output).toContain("HREF = 'about:srcdoc#order'")
    expect(output).not.toContain('_top')
    expect(output).toContain('#a%20b')
    expect(html).not.toContain('srcdoc')
    expect(previewSectionLinks(output, site.name)).toBe(output)
  })
  it('leaves raw text, SVG references, external links and code alone', () => {
    const html = `<script>let x = '<a href="#js">'</script><style>a:after{content:'<a href="#css">'}</style><textarea><a href="#text"></textarea><!-- <a href="#ignore"> --><use href="#logo"/><a data-href="#data" title="href='#sample'" href="other.html#section"><a href="https://example.org/#news"><a href="mailto:hi@example.org">`
    expect(previewSectionLinks(html, site.name)).toBe(html)
  })
  it('uses the page title and creates one durable card per saved site', () => {
    expect(artifactTitle(site)).toBe('Miriams Bees & Co.')
    expect(artifactTitle({ ...site, content: '<svg><title>icon</title></svg>' })).toBe('my site')
    expect(isWebsite({ ...site, kind: 'md' })).toBe(false)
    expect(isWebsite({ ...site, content: 'draft only' })).toBe(false)
    const cards = artifactsByTurn([site], [{ id: 'a', role: 'assistant', createdAt: 12 }, { id: 'b', role: 'assistant', createdAt: 16 }])
    expect(cards.get('a')).toEqual([site])
    expect(cards.has('b')).toBe(false)
  })
  it('ignores reads, failures, stale files and repeated writes', () => {
    const accept = watchArtifactWrites(20)
    const tool = { name: 'create_artifact', id: 'x', status: 'success' }
    expect(accept({ ...tool, name: 'read_artifact' })).toBeUndefined()
    expect(accept({ ...tool, status: 'error' })).toBeUndefined()
    expect(accept({ ...tool, status: 'start', args: { name: site.name } })).toBeUndefined()
    const resolve = accept(tool)!
    expect(resolve([{ ...site, name: 'unrelated.html' }, { ...site, updatedAt: 10 }])).toBeUndefined()
    expect(resolve([site])).toBe(site)
    expect(accept({ ...tool, name: 'edit_artifact_section' })!([site])).toBeUndefined()
  })
})

it.each(['md', 'txt', 'tsx', 'json', 'csv', 'py', 'js', 'svg', 'png', 'pdf', 'zip'])('embeds and opens %s on the first successful write', (kind) => {
  const doc = { ...site, name: `report.${kind}`, kind, content: 'draft' }
  const watch = watchArtifactWrites(20)
  const event = { id: 'x', name: 'create_artifact', args: { name: doc.name } }
  expect(watch({ ...event, status: 'start' })).toBeUndefined()
  expect(watch({ ...event, status: 'success' })!([doc])).toBe(doc)
  expect(artifactsByTurn([doc], [{ id: 'first', role: 'assistant', createdAt: 10 }]).get('first')).toEqual([doc])
})

it('decodes explicit binary data without trusting the supplied content type', () => {
  const binary = { name: 'picture.png', kind: 'png', content: 'data:text/html;base64,AQID' }
  expect(binarySource(binary)?.src).toBe('data:image/png;base64,AQID')
  expect([...binarySource(binary)!.bytes]).toEqual([1, 2, 3])
  expect(binarySource({ ...binary, content: 'bad binary' })).toBeUndefined()
  expect(binarySource({ ...binary, kind: 'js' })).toBeUndefined()
})
