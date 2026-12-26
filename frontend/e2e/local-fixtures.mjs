/** Exercise the shipped bundle including its normal API base. Keep streaming
 * responses on the ephemeral test server and prevent any external API call. */
export async function installLocalFixtures(page, origin) {
  await page.route('**/api/**', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort('blockedbyclient'))
  await page.addInitScript(() => {
    if (window !== window.top) return
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname.startsWith('/api/') && url.origin !== location.origin) {
        const local = location.origin + url.pathname + url.search
        return fetch(input instanceof Request ? new Request(local, input) : local, init)
      }
      return fetch(input, init)
    }
  })
}
