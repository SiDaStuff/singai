// Lightweight, deterministic verification of an agent-authored HTML document,
// scored the way the sandboxed preview actually renders it. The preview runs
// scripts (in an opaque origin, with in-memory storage shims) so ordinary pages
// work; what it CANNOT do is reach the network for same-origin data or rely on
// the host app. This checker scans the source and returns a short, concrete,
// actionable warning the model sees in the document-tool result, so it can fix
// the artifact on the next loop pass instead of shipping a page the user can't
// see. It is intentionally pure + deterministic (no DOM, no network), bounded in
// size, and cheap — run synchronously after create/edit_document.

import { brokenSectionLinks } from './artifactPreview'
import { methodForKind } from './fileKinds'
import { websiteReview } from './websiteReview'

/** Expand internal \n escapes and un-\n-encode a CSS block so multi-line selectors
 *  and rules (common in authored CSS) still match. */
function unescape(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
}

export interface ArtifactCheck {
  /** A short, model-actionable finding, or undefined when the page looks fine. */
  warning?: string
  hasScripts: boolean
}

/** Count elements hidden by default and only revealed by JS. Detection: a CSS rule
 *  like `.reveal{opacity:0;...}` (a class whose opacity is 0 by default), that
 *  class applied to markup elements, AND a reveal mechanism in a script. Returns
 *  the number of such elements (0 = none). */
function countJsHiddenBlocks(content: string): number {
  const css = unescape(content)
  // Find a default-hidden class rule: `.<name>{...opacity:0...}` or
  // `.<name>, .<name2>{...opacity:0...}`.
  const ruleRe = /\.([A-Za-z][\w-]*)\s*\{[^}]*opacity\s*:\s*0[^}]*\}/
  const m = ruleRe.exec(css)
  if (!m) return 0
  const cls = m[1]
  // It only "hides" if a script reveals it (else the content is just gone — a
  // genuine bug, but that's not our concern here; we care about JS-dependence).
  const hasJsReveal =
    /IntersectionObserver/.test(css) || /classList/.test(css)
  if (!hasJsReveal) return 0
  // Count elements that carry this hiding class in markup.
  const elems = css.match(new RegExp(`class\\s*=\\s*["'][^"']*\\b${cls}\\b`, 'g'))
  return elems ? elems.length : 0
}

/** Count <script> blocks that inject visible text the markup can't show without
 *  them. */
function countContentInjectingScripts(content: string): number {
  const css = unescape(content)
  const block = /<script\b[^>]*>([\s\S]*?)<\/script>/gi
  let n = 0
  let m: RegExpExecArray | null
  while ((m = block.exec(css)) !== null) {
    if (/textContent\s*=|\.innerHTML\s*=|document\.write/.test(m[1])) n++
  }
  return n
}

/** Count external resources the opaque-origin preview cannot load reliably
 *  (relative paths resolve against the app origin, not the document). */
function countBrokenRelativeAssets(content: string): number {
  const css = unescape(content)
  const re = /(?:src|href)\s*=\s*["'](?!https?:|data:|#|mailto:|tel:|\/\/)([^"']+)["']/gi
  let n = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) {
    // Ignore in-page anchors and empty values.
    if (m[1].trim() === '') continue
    n++
  }
  return n
}

function countTags(s: string, tag: string): { open: number; close: number } {
  const open = (s.match(new RegExp(`<${tag}\\b`, 'gi')) || []).length
  const close = (s.match(new RegExp(`</${tag}>`, 'gi')) || []).length
  return { open, close }
}

function unbalancedContainers(content: string): string[] {
  const css = unescape(content)
  const bad: string[] = []
  for (const tag of ['html', 'body', 'section', 'header', 'footer']) {
    const { open, close } = countTags(css, tag)
    if (open !== close) bad.push(`<${tag}> (${open} open / ${close} close)`)
  }
  return bad
}

function clip(s: string, n = 900): string {
  return s.length <= n ? s : s.slice(0, n) + '…'
}

/** Inspect an HTML document and return a bounded, actionable warning when it
 *  would render poorly (or hide content) in the script-disabled preview. */
export function checkArtifact(kind: string, content: string, prompts: string[] = []): ArtifactCheck {
  const hasScripts = /<script\b/i.test(content)
  const base: ArtifactCheck = { hasScripts }
  if (methodForKind(kind) !== 'html' || content.trim() === '') {
    return base
  }

  const warnings: string[] = []
  const broken = brokenSectionLinks(content)
  if (broken) warnings.push(`${broken} section link(s) have a missing or duplicate target. Match each href fragment to one unique id, including navigation and order links.`)
  if (prompts.length) warnings.push(...websiteReview(content, prompts))

  const hidden = countJsHiddenBlocks(content)
  if (hidden > 0) {
    warnings.push(
      `${hidden} block(s) start hidden (opacity:0 / transform) and are revealed only by JavaScript. If the reveal script fails, those sections stay invisible. Make the content visible by default and add the entrance effect as an enhancement — e.g. keep opacity:1 by default and only animate when a class like .show is added.`
    )
  }

  const inject = countContentInjectingScripts(content)
  if (inject > 0) {
    warnings.push(
      `${inject} <script> block(s) inject visible text (textContent/innerHTML/write). If a script throws, those slots render blank. Prefer static text in the markup and let the script only update it (e.g. <span id="year">2026</span>).`
    )
  }

  const relative = countBrokenRelativeAssets(content)
  if (relative > 0) {
    warnings.push(
      `${relative} asset reference(s) use a relative path (src/href). The preview runs the document from an isolated origin, so relative files are not available — inline the asset (data: URL) or use an absolute https:// URL.`
    )
  }

  const unbalanced = unbalancedContainers(content)
  if (unbalanced.length > 0) {
    warnings.push(
      `Unbalanced container tags: ${unbalanced.join(', ')}. The browser auto-closes them and can break layout; close every tag you open.`
    )
  }

  if (warnings.length === 0) return base
  return {
    ...base,
    warning: clip(
      'HTML deliverable is checked against the isolated preview:\n- ' +
        warnings.map((w) => clip(w, 280)).join('\n- ')
    ),
  }
}