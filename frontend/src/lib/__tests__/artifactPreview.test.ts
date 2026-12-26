import { describe, expect, it } from 'vitest'
import { artifactTitle, isWebsite, previewSectionLinks, sitesByTurn, watchWebsiteWrites } from '../artifactPreview'

const site = { accountId: 'a', conversationId: 'c', id: '1', name: 'folder/my-site.html', kind: 'html', content: '<title>Miriams Bees &amp; Co.</title><main>Hello</main>', createdAt: 14, updatedAt: 21 }

describe('isolated website preview', () => {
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
    const cards = sitesByTurn([site], [{ id: 'a', role: 'assistant', createdAt: 12 }, { id: 'b', role: 'assistant', createdAt: 16 }])
    expect(cards.get('a')).toEqual([site])
    expect(cards.has('b')).toBe(false)
  })
  it('ignores reads, failures, stale files and repeated writes', () => {
    const accept = watchWebsiteWrites(20)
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
