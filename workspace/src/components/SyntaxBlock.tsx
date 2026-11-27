import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter'
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism'
import { oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism'
import { useTheme } from '../lib/theme'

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