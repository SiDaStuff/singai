/// <reference types="react-syntax-highlighter" />
import type { ComponentType } from 'react'
import SyntaxHighlighterRaw from 'react-syntax-highlighter/dist/esm/prism-async-light'
import oneDark from 'react-syntax-highlighter/dist/esm/styles/prism/one-dark'
import oneLight from 'react-syntax-highlighter/dist/esm/styles/prism/one-light'
import { useTheme } from '../lib/theme'

const SyntaxHighlighter = SyntaxHighlighterRaw as unknown as ComponentType<{
  language: string
  style: unknown
  customStyle?: Record<string, string | number>
  codeTagProps?: { style?: Record<string, string> }
  wrapLongLines?: boolean
  children: string
}>

export function SyntaxBlock({ lang, code }: { lang: string; code: string }) {
  const { theme } = useTheme()
  return (
    <SyntaxHighlighter
      language={lang}
      style={theme === 'dark' ? oneDark : oneLight}
      customStyle={{ margin: 0, borderRadius: '0 0 10px 10px', fontSize: '0.85rem' }}
      codeTagProps={{ style: { fontFamily: 'var(--font-mono)' } }}
      wrapLongLines
    >
      {code}
    </SyntaxHighlighter>
  )
}
