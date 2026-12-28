/** Present the request immediately, before the first provider event. Only use
 * text supplied in this turn. Never invent a business name, fact or phase. */
export interface WebsiteRequest {
  name: string
  onePage: boolean
  business: boolean
  edit: boolean
}

function shortLabel(text: string, limit: number): string {
  const chars = Array.from(text.slice(0, limit * 2 + 1))
  if (chars.length <= limit) return text
  const cut = chars.slice(0, limit - 1).join('')
  const boundary = cut.search(/\s+\S*$/)
  return (boundary > 0 ? cut.slice(0, boundary) : cut) + '…'
}

export function websiteRequest(prompt: string): WebsiteRequest | undefined {
  const input = prompt.slice(0, 1200).replace(/\s+/g, ' ').trim()
  const page = /\b(?:web\s*site|web\s*page|landing\s*page|home\s*page|html\s*(?:site|page)|site)\b/i.exec(input)
  if (!page) return
  const before = input.slice(0, page.index)
  const create = /\b(?:create|make|build|design|generate|code|draft|construct|write|need|want)\b/i.test(before)
  const edit = /\b(?:edit|revise|redesign|fix|update|change|modify|improve|add)\b/i.test(before)
  if ((!create && !edit) || /\b(?:don['’]t|do not|how (?:do|can|to)|explain|teach|ideas? for|instructions? for|prompt for|tutorial)\b/i.test(before)) return
  const after = input.slice(page.index + page[0].length)
  const raw = /^\s+(?:for|about|called|named|titled)\s+(.+)/i.exec(after)?.[1] ?? ''
  const quoted = /^["“]([^"”]+)["”]|^'(.+?)'(?:\s|[.,]|$)/.exec(raw)
  const candidate = quoted?.[1] ?? quoted?.[2] ?? raw.split(/[,;!?]|[.]\s|\s+(?:with|using|that|where|which|and (?:make|include|add)|in the style|one[- ]page|please)\b/i)[0].replace(/[.:]+$/, '').trim()
  const name = !candidate || /^(?:me|us|a|an|the|my|our|this|your)\b/i.test(candidate) || /[<>{}\n]/.test(candidate) || candidate.length > 65 ? '' : candidate
  return {
    name,
    onePage: /\b(?:one|1|single)[- ]page\b/i.test(input),
    business: /\b(?:my|our)\b.{0,45}\b(?:business|shop|store|company|bakery|restaurant|brand)\b|\b(?:sell|prices?|orders?|products?|e-?commerce|small business)\b/i.test(input),
    edit: edit && !create,
  }
}

export function conversationTitle(prompt: string): string {
  const label = prompt.slice(0, 1400).trim().replace(/\s+/g, ' ')
  const site = websiteRequest(label)
  if (site?.name) return shortLabel(`${site.name} ${site.onePage ? 'one-page ' : ''}website`, 60)
  // Short prompts often double as a user-chosen title. Preserve them verbatim.
  const title = label.length > 42 ? label.replace(/^(?:(?:hi|hello)[,!]?\s+)?(?:(?:could|can|would) you\s+)?(?:please\s+)?(?:help me (?:to )?)?/i, '') : label
  return shortLabel(title, 60) || 'New conversation'
}

/** Brief, explicitly labelled context while a provider has no public summary.
 * Never use attachment bodies, a previous chat, or inferred model actions. */
export function requestContext(prompt?: string) {
  if (prompt === undefined) return undefined
  const line = prompt.slice(0, 240).trim().split(/[\r\n]/, 1)[0].replace(/\s+/g, ' ')
  if (!line || /[`<>{}@]|\[\[|:\/\/|\b(?:password|secret|token|api[_ -]?key)\b|\S{36}/i.test(line)) return undefined
  return shortLabel(line, 76)
}

/** Older servers saved reserved notices after prose. Hide them in assistant
 * display and copy, preserving examples inside inline and fenced code. */
export function assistantProse(text: string): string {
  if (!text.includes('[[sing:') && !text.includes('[[focus:')) return text
  let code = '', result = '', start = 0
  for (const match of text.matchAll(/`+|~{3,}|\n|\[\[(?:sing|focus):[^\r\n]*?(?:\]\]|(?=\r|\n|$))/g)) {
    const token = match[0]
    if (token[0] === '[') {
      if (!code) {
        result += text.slice(start, match.index)
        start = match.index + token.length
      }
    } else if (token === '\n') {
      if (code.length < 3) code = ''
    } else if (!code) code = token
    else if (token === code || (code.length >= 3 && token.startsWith(code))) code = ''
  }
  return start ? result + text.slice(start) : text
}

/** Only tidy the unfinished tail while streaming. Persist, copy and render the
 * exact provider text at completion. Never rewrite fenced or inline code. */
export function streamingMarkdown(text: string): string {
  if (!text || text.length > 8192) return text
  const fences = text.match(/^ {0,3}(?:```+|~~~+)/gm)
  if (fences && fences.length % 2 !== 0) return text
  const start = text.lastIndexOf('\n') + 1
  let tail = text.slice(start)
  if (/^\s*(?:[-+*]|\d+[.)]|#{1,6}|\*\*|__)\s*$/.test(tail)) return text.slice(0, start).trimEnd()
  if (tail.length > 2048 || /`/.test(tail) || /^ {4}/.test(tail)) return text
  // Partial links are plain labels until the closing parenthesis arrives.
  tail = tail.replace(/!?\[([^\]\n]*)\](?:\([^)]*)?$/, '$1')
  for (const token of ['**', '__', '~~']) {
    const index = tail.lastIndexOf(token)
    if (index === -1 || tail[index - 1] === '\\' || (tail.split(token).length - 1) % 2 === 0) continue
    tail = tail.slice(0, index) + tail.slice(index + token.length)
  }
  return text.slice(0, start) + tail
}
