// Unit tests for the ARTIFACT section tooling (pure string helpers).
import { describe, it, expect } from 'vitest'
import {
  indexArtifactSections,
  lineRangeChars,
  sectionContaining,
} from '../artifactTools'

describe('indexArtifactSections', () => {
  it('indexes markdown ATX headings into contiguous sections', () => {
    const content = [
      '# Overview',
      'Some intro text.',
      '',
      '## Setup',
      'Run this.',
      '',
      '### Install',
      'npm i',
    ].join('\n')
    const sections = indexArtifactSections(content)
    expect(sections.map((s) => s.title)).toEqual(['Overview', 'Setup', 'Install'])
    // First section runs from its heading to just before the next heading.
    expect(sections[0]).toMatchObject({ startLine: 1, endLine: 3 })
    // Setup section: lines 4-6.
    expect(sections[1]).toMatchObject({ startLine: 4, endLine: 6 })
    // Install section: lines 7-8 (to EOF).
    expect(sections[2]).toMatchObject({ startLine: 7, endLine: 8 })
    // Character offsets are monotonic and tile the file.
    for (let i = 1; i < sections.length; i += 1) {
      expect(sections[i].startChar).toBeGreaterThanOrEqual(sections[i - 1].endChar)
    }
  })

  it('recognizes HTML heading elements', () => {
    const content = '<!doctype html>\n<h1>Home</h1>\n<p>Hi</p>\n<h2>About</h2>\n<p>More</p>'
    const sections = indexArtifactSections(content)
    expect(sections.map((s) => s.title)).toEqual(['Home', 'About'])
  })

  it('parses quoted angle brackets and nested heading text without executing markup', () => {
    const content = '<h2 title="a > b"><em>Safe</em> &amp; sound</h2>'
    expect(indexArtifactSections(content)[0].title).toBe('Safe & sound')
    expect(indexArtifactSections('<h2 onclick="window.__ran = true">Safe</h2>')[0].title).toBe('Safe')
    expect((window as unknown as Record<string, unknown>).__ran).toBeUndefined()
  })

  it('indexes setext headings', () => {
    const content = ['Title', '=====', 'body', '', 'Sub', '----', 'more'].join('\n')
    expect(indexArtifactSections(content).map((s) => s.title)).toEqual(['Title', 'Sub'])
  })

  it('captures code comment banners / declarations as sections', () => {
    const content = [
      '// Entry point module',
      'export function main() {}',
      '',
      'function helper() {}',
    ].join('\n')
    const titles = indexArtifactSections(content).map((s) => s.title)
    expect(titles).toContain('Entry point module')
    expect(titles).toContain('helper')
  })

  it('returns [] for empty or unheaded content', () => {
    expect(indexArtifactSections('')).toEqual([])
    expect(indexArtifactSections('just some plain\ntext\nwith no headings')).toEqual([])
  })
})

describe('lineRangeChars', () => {
  it('maps a 1-based inclusive line range to char offsets', () => {
    const content = 'a\nbb\nccc\n'
    const { start, end } = lineRangeChars(content, 2, 2)
    expect(content.slice(start, end)).toBe('bb')
  })

  it('clamps an out-of-range range to the file', () => {
    const content = 'one\ntwo\n'
    const { start, end } = lineRangeChars(content, 1, 99)
    expect(content.slice(start, end)).toBe('one\ntwo')
  })
})

describe('sectionContaining', () => {
  it('finds the section a given char offset belongs to', () => {
    const content = '# A\nhello\n## B\nworld'
    const s = sectionContaining(content, content.indexOf('world'))!
    expect(s.title).toBe('B')
  })
})