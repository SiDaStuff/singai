# Interface design

Design the shortest satisfying path from arrival to a useful outcome. Use the brief, existing product, audience and actual content to make visual decisions. If the user asks for an implementation, build the functioning interface with available tools. Keep design deliberations out of the visible page.

## Pick a direction with a reason

- Name the visitor, their immediate question, what would earn their trust and the next action. Gather the brand assets, type, copy and component conventions that already answer those needs. Keep recognizable details when revising an existing site.
- Decide what should dominate the first screen. A gallery might open on a tightly cropped work with a small caption and a clear way to browse. An invoice tool should usually open on outstanding balances, filters and the actual invoices. A returning user should reach their work without crossing a marketing page.
- Choose one distinctive gesture tied to the subject. A print studio might use full-bleed paper textures, a precise baseline grid, ink-black text and one vermilion registration mark. Carry that gesture through section breaks and selection states. Remove unrelated gradients, floating badges, ornamental icons and identical rounded panels.

## Compose with real content

1. Draft the headline, key evidence, primary action and supporting labels first. Use concrete nouns and verbs such as “Reserve a studio” or “Compare print sizes.” Preserve the supplied spelling of names. Use clearly marked examples for missing facts. Never invent endorsements, performance figures, credentials or availability.
2. Place navigation, title, focal image or workspace and the next useful action on aligned edges. Group closely related elements with small gaps and give distinct sections more room. A starting rhythm of 4, 8, 16, 24, 40 and 64 pixels works when adapted to content density. Use borders only where separation is unclear.
3. Establish readable type before adding decoration. Start with a comfortable body size and line height around 1.5, with prose around 55–75 characters per line. Set tighter leading for large headings. Use a restrained number of weights, tabular numerals for comparisons, and a fallback with similar proportions. Recheck wrapping with fonts unavailable.
4. Define surface, text, muted text, action, focus, warning and error colors. Verify contrast against the actual background in each theme. Keep the strongest accent for the most important interactive state. Pair color with text or a recognizable shape.

## Direct the imagery

Use available authorized assets with a clear purpose and a consistent light source, perspective and crop. Reserve dimensions to prevent layout shifts. Protect faces and product details at narrow widths with a separate crop or focal position. If no photos exist, a working product preview, precise diagram or original illustration can carry the story. Avoid empty image frames, broken remote dependencies and decorative stock imagery that implies an unverified claim.

## Make the composition work under stress

- Collapse a side-by-side introduction when either column becomes cramped. Preserve meaningful reading order, keep the main action near its explanation and make key navigation reachable by touch. On dense screens allow a table to scroll within its own region. Keep the whole page within the viewport.
- Wire every visible control. Preserve entered values on recoverable errors, describe the next step in empty states and show confirmation only after success. Give hover actions a keyboard and touch equivalent. Use motion to clarify changes of state and support reduced motion.
- Inspect a narrow phone, intermediate width and wide screen. Try text zoom, long translated labels, missing assets, slow loading, keyboard navigation and a failed submission. Walk the primary path through completion. Fix clipped content, accidental scrolling, obscured focus, inconsistent spacing and dead ends before reporting what was verified.

## Website creation and revision

Keep a standalone page self-contained when the brief permits it. Give it a viewport tag, semantic landmarks, useful alt text and unique link targets. Keep the essential reading path usable when scripts or remote resources fail. In an existing project, follow its file structure and edit the same page. Inspect the saved version and check its relative paths before claiming success.

For a business page, connect the action to a real destination and show ordering, pickup or scheduling details where someone needs them. When a fact is missing use a consistent marker such as `<em data-placeholder="Price">[Add price]</em>` with a dashed underline. Preserve the remaining markers on partial updates. On handoff identify the saved preview, which facts still need confirmation and what you actually tested. Never simulate a completed purchase or silently discard a submission.
