/** Stable paragraph boundaries let React reuse the rendered prefix while the
 * last block streams. Keep fenced examples and display math in a single block.
 * Never discard or reorder characters, even with incomplete model output. */
export function markdownBlocks(source: string, target = 4096): string[] {
  if (source.length <= target) return [source]
  const blocks: string[] = []
  let offset = 0
  let fence = ''
  let displayMath = ''
  const boundary = /^ {0,3}(`{3,}|~{3,})[^\n]*|^[ \t]{0,3}(\$\$|\\\[|\\\])[ \t]*\r?$|\r?\n[ \t]*\r?\n/gm
  for (const match of source.matchAll(boundary)) {
    const marker = match[1]
    if (marker && !displayMath) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence) && !match[0].trim().slice(marker.length)) fence = ''
    } else if (match[2] && !fence) {
      if (displayMath === match[2]) displayMath = ''
      else if (!displayMath && match[2] !== '\\]') displayMath = match[2] === '\\[' ? '\\]' : '$$'
    } else if (!fence && !displayMath && !marker) {
      const end = match.index + match[0].length
      if (end - offset >= target) {
        blocks.push(source.slice(offset, end))
        offset = end
      }
    }
  }
  if (offset < source.length) blocks.push(source.slice(offset))
  return blocks
}
