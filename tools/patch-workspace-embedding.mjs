// Patch workspace/src/lib/api.ts + AdminPage.tsx with Embedding settings (CRLF-safe)
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs'

// 1. api.ts: add the EmbeddingConfig type after WebSearchConfig, and the
//    adminApi methods after web-search methods.
{
  const p = 'workspace/src/lib/api.ts'
  let s = readFileSync(p, 'utf8')
  const orig = s
  let lf = s.replace(/\r\n/g, '\n')

  if (!lf.includes('export interface EmbeddingConfig')) {
    const anchor = "export interface WebSearchConfig {\n"
    const idx = lf.indexOf(anchor)
    if (idx >= 0) {
      const endAnchor = '  api_key_configured: boolean\n}\n'
      const endIdx = lf.indexOf(endAnchor, idx) + endAnchor.length
      const insert =
        `\n/** Admin embedding-model settings (Admin → Embedding settings). The API key is\n *  never returned by the backend; \`api_key\` is only sent when the admin types a\n *  new one. */\nexport interface EmbeddingConfig {\n  enabled: boolean\n  endpoint: string\n  model: string\n  key_configured: boolean\n  chunk_size: number\n  chunk_overlap: number\n}\n\n/** Result of testing the configured embedding endpoint. */\nexport interface EmbeddingTestResult {\n  ok: boolean\n  dimensions: number\n  latency_ms: number\n}\n`
      lf = lf.slice(0, endIdx) + insert + lf.slice(endIdx)
    } else {
      console.log('WARN: WebSearchConfig anchor not found in workspace api.ts')
    }
  }

  if (!lf.includes('async getEmbeddingConfig')) {
    const anchor = "  async setWebSearchConfig(config: WebSearchConfig): Promise<WebSearchConfig> {\n    return request('/admin/web-search', { method: 'PATCH', body: JSON.stringify(config) })\n  },\n"
    if (lf.includes(anchor)) {
      const insert =
        `\n  // ---- Embedding model (document Q&A) ----\n  async getEmbeddingConfig(): Promise<EmbeddingConfig> {\n    return request('/admin/embedding')\n  },\n  async setEmbeddingConfig(config: Omit<EmbeddingConfig, 'key_configured'> & { api_key?: string }): Promise<EmbeddingConfig> {\n    return request('/admin/embedding', { method: 'PATCH', body: JSON.stringify(config) })\n  },\n  async testEmbedding(): Promise<EmbeddingTestResult> {\n    return request('/admin/embedding/test', { method: 'POST' })\n  },\n  async clearEmbeddingChunks(): Promise<void> {\n    await request('/admin/embedding/chunks', { method: 'DELETE' })\n  },\n`
      lf = lf.replace(anchor, anchor + insert)
    } else {
      console.log('WARN: web-search methods anchor not found in workspace api.ts')
    }
  }

  if (lf !== s.replace(/\r\n/g, '\n')) {
    writeFileSync(p, lf.replace(/\n/g, '\r\n'))
    console.log('api.ts patched')
  } else {
    console.log('api.ts already patched or unchanged')
  }
}

// 2. AdminPage.tsx: add the import + render.
{
  const p = 'workspace/src/pages/AdminPage.tsx'
  let s = readFileSync(p, 'utf8')
  const orig = s
  const lf = s.replace(/\r\n/g, '\n')

  const imp = "import { WebSearchSettings } from '../components/AdminWebSearch'\n"
  if (!lf.includes("import { EmbeddingSettings } from '../components/EmbeddingSettings'")) {
    const next = lf.replace(imp, imp + "import { EmbeddingSettings } from '../components/EmbeddingSettings'\n")
    s = next.replace(/\n/g, '\r\n')
    console.log('AdminPage import added:', next !== lf)
  }

  const lf2 = s.replace(/\r\n/g, '\n')
  const wsRender = '      <WebSearchSettings />\n'
  if (lf2.includes(wsRender) && !lf2.includes('<EmbeddingSettings />')) {
    const next = lf2.replace(wsRender, wsRender + '      <EmbeddingSettings />\n')
    s = next.replace(/\n/g, '\r\n')
    console.log('AdminPage render added:', next !== lf2)
  }
  if (s !== orig) writeFileSync(p, s)
}

// 3. Copy the EmbeddingSettings component over to workspace.
copyFileSync('frontend/src/components/EmbeddingSettings.tsx', 'workspace/src/components/EmbeddingSettings.tsx')
console.log('EmbeddingSettings.tsx copied to workspace')