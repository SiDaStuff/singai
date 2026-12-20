/** Inline Vite's entry stylesheet so the first app render does not wait on a
 * separate CSS request. The stylesheet is small and both app shells already
 * permit inline styles in their production CSP. */
export function inlineEntryCss() {
  return {
    name: 'inline-entry-css',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, context) {
        const bundle = context.bundle
        if (!bundle) return html

        const stylesheetLinks = html.match(/<link\b(?=[^>]*\brel=["']stylesheet["'])[^>]*>/gi) ?? []
        for (const link of stylesheetLinks) {
          const hrefMatch = link.match(/\bhref=["']([^"']+)["']/i)
          if (!hrefMatch) continue

          const fileName = new URL(hrefMatch[1], 'https://vite.invalid/').pathname.replace(/^\/+/, '')
          const asset = bundle[fileName]
          if (!asset || asset.type !== 'asset') continue

          const css = typeof asset.source === 'string'
            ? asset.source
            : new TextDecoder().decode(asset.source)
          html = html.replace(link, `<style>${css}</style>`)
          // Lazy chunks may still reference this asset in their preload map.
        }
        return html
      },
    },
  }
}
