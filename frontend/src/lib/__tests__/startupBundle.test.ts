/// <reference types="node" />
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const assets = join(process.cwd(), '..', 'workspace', 'dist', 'assets')

describe('desktop production startup bundle', () => {
  it('keeps syntax highlighter grammars out of the initial app chunk', () => {
    const files: string[] = readdirSync(assets).filter((file: string) => file.endsWith('.js'))
    const entry = files
      .map((file: string) => ({ file, source: readFileSync(join(assets, file), 'utf8') }))
      .filter(({ file, source }: { file: string; source: string }) => /^index-[^/]+\.js$/.test(file) || (source.includes('Sing AI') && source.includes('getBoundingClientRect')))
      .sort((a: { file: string }, b: { file: string }) => statSync(join(assets, b.file)).size - statSync(join(assets, a.file)).size)[0]
    expect(entry, 'the Vite app entry exists').toBeTruthy()
    const entryBytes = statSync(join(assets, entry!.file)).size
    const eagerGrammmars = files.filter((file: string) => /(?:prism|hljs)-.+-[A-Z\d]{6,}\.js$/.test(file))
    const eagerGrammarBytes = eagerGrammmars.reduce((total: number, file: string) => total + statSync(join(assets, file)).size, 0)
    expect(entryBytes).toBeLessThan(1_250_000)
    expect(eagerGrammarBytes).toBe(0)
  })
})
