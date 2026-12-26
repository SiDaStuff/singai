import { websiteRequest } from './chatExperience'

/** Review author-supplied page copy against user turns from this chat only.
 * These are revision hints, never a block on saving or a claim of fact checking.
 * Return categories only so a tool result cannot disclose conversation history. */
export function websiteReview(html: string, prompts: string[]): string[] {
  const brief = prompts.map(websiteRequest).reverse().find((site) => site && !site.edit)
  if (!brief) return []
  const notes: string[] = []
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
  const copy = markup.replace(/<[^>]*>/g, ' ').replace(/&amp;/gi, '&').replace(/&(?:apos|#39);/gi, "'").replace(/\s+/g, ' ')
  const facts = prompts.join(' ').toLowerCase()
  if (brief.name && !copy.includes(brief.name) && !/\b(rename|rebrand|name (?:it|is)|call it)\b/.test(facts)) {
    notes.push('Check the name against the brief. Preserve the exact spelling, case and punctuation in the title and copy.')
  }
  if (!/<meta\s[^>]*name\s*=\s*["']?viewport\b/i.test(markup)) notes.push('Add a responsive viewport meta tag and check the small-screen layout.')
  if (!brief.business || /\b(?:fictitious|fictional|invent|dummy|make up|fake data)\b/.test(facts)) return notes
  const unknown = new Set<string>()
  const assertions = copy.replace(/\[[^\]]{0,120}\]/g, '').split(/[.!?\n]/).filter((s) => !/\b(?:sample|example|illustrative|placeholder)\b/i.test(s)).join(' ')
  const claims: [RegExp, string][] = [
    [/\b(?:since|established in|founded in)\s+(?:19|20)\d\d|\b\d+\+? years? (?:of|in)\b/gi, 'history'],
    [/\b(?:certified|organic|unfiltered|unpasteurized|pesticide[- ]free|award[- ]winning|family[- ]owned|hand[- ]harvested|cold[- ]pressed|sustainably sourced|raw honey)\b/gi, 'production or certification claims'],
    [/(?:[$£€]\s*\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s*(?:USD|EUR|GBP)\b)/gi, 'prices'],
  ]
  for (const [pattern, category] of claims) {
    for (const [value] of assertions.matchAll(pattern)) {
      if (!facts.includes(value.toLowerCase())) { unknown.add(category); break }
    }
  }
  for (const [, address] of markup.matchAll(/href\s*=\s*["'](?:mailto|tel):([^?"']+)/gi)) {
    if (!facts.includes(address.toLowerCase().trim())) unknown.add('contact details')
  }
  if (unknown.size) notes.push(`Check ${[...unknown].join(', ')} against supplied sources. Replace unsupported details with visible marked fill-ins. Label example products clearly.`)
  const markers = /data-placeholder\b|\[(?:add|your|insert|enter|price|size|weight|contact|email|phone)\b/i.test(markup)
  if (markers && !/dashed/i.test(html)) notes.push('Give fill-ins a consistent dashed underline and italic styling so the owner can spot them.')
  if (/\b(?:honey|sell|shop|store|orders?|products?|bakery)\b/i.test(facts) && !/\b(?:order|buy|shop|contact|pickup|delivery|enquire|inquire)\b/i.test(copy)) {
    notes.push('Give visitors a clear way to order or make contact. Use a visible fill-in for missing instructions.')
  }
  return notes
}
