import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'

async function harness({ mode = 'auto', approval = false, result = {}, desktop = true, refreshFailures = 0 } = {}) {
  const sent = [], prompts = [], posts = []
  let handler, refreshes = 0
  const snapshot = { servers: [{ name: 'fixture', status: 'connected', tools: 1 }], tools: [{ server: 'fixture', name: 'echo' }], errors: [] }
  const modules = {
    './workspaceBridge': { isDesktop: () => desktop, workspaceApi: { getMcpStatus: async () => snapshot, refreshMcpServers: async () => { refreshes++; if (refreshes <= refreshFailures) throw new Error('temporary connection failure'); return snapshot }, mcpRequest: async (...args) => { sent.push(args); return result } } },
    './agentMode': { getAgentMode: () => mode },
    './agentTools': { requestExternalApproval: async (...args) => { prompts.push(args); return approval } },
    './api': { getLocalToolHandler: () => (req) => posts.push(['previous', req]), setLocalToolHandler: (fn) => { handler = fn }, postToolResult: async (...args) => posts.push(args) },
  }
  const source = await readFile(new URL('../src/lib/mcpTools.ts', import.meta.url), 'utf8')
  const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
  const module = new vm.SourceTextModule(javascript)
  await module.link((name) => {
    const values = modules[name]
    if (!values) throw new Error(`Unexpected import ${name}`)
    return new vm.SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value) })
  })
  await module.evaluate()
  return { api: module.namespace, sent, prompts, posts, refreshes: () => refreshes, handler: () => handler }
}
test('Plan permits discovery and refuses effects before approval or IPC', async () => {
  const h = await harness({ mode: 'plan', approval: true })
  assert.equal((await h.api.handleMcpRequest({ tool_id: 'discover_mcp', args: {} })).servers[0].name, 'fixture')
  assert.match((await h.api.handleMcpRequest({ tool_id: 'mcp_request', args: { server: 'fixture', method: 'tools/call', params: {} } })).error, /Plan mode/)
  assert.equal(h.sent.length, 0); assert.equal(h.prompts.length, 0)
})
test('Every external effect needs approval, including Yolo mode', async () => {
  for (const mode of ['ask', 'auto', 'yolo']) {
    const h = await harness({ mode })
    const response = await h.api.handleMcpRequest({ tool_id: 'mcp_request', args: { server: 'fixture', method: 'tools/call', params: { name: 'echo', arguments: {} } } })
    assert.match(response.error, /declined/); assert.equal(h.sent.length, 0); assert.equal(h.prompts.length, 1)
  }
})
test('Approved requests preserve MCP content and propagate isError', async () => {
  const result = { isError: true, content: [{ type: 'text', text: 'failed' }] }
  const h = await harness({ approval: true, result })
  const params = { name: 'echo', arguments: { text: 'hello' } }
  const response = await h.api.handleMcpRequest({ tool_id: 'mcp_request', args: { server: 'fixture', method: 'tools/call', params } })
  assert.deepEqual(h.sent[0], ['fixture', 'tools/call', params]); assert.deepEqual(response.result, result); assert.match(response.error, /reported an error/)
})
test('Ask gates discovery requests, Auto permits them, malformed params never send', async () => {
  const ask = await harness({ mode: 'ask' })
  await ask.api.handleMcpRequest({ tool_id: 'mcp_request', args: { server: 'fixture', method: 'tools/list' } })
  assert.equal(ask.sent.length, 0)
  const auto = await harness()
  await auto.api.handleMcpRequest({ tool_id: 'mcp_request', args: { server: 'fixture', method: 'tools/list' } })
  assert.deepEqual(auto.sent[0], ['fixture', 'tools/list', {}])
  assert.match((await auto.api.handleMcpRequest({ tool_id: 'mcp_request', args: { server: 'fixture', method: 'tools/list', params: [] } })).error, /object params/)
  assert.equal(auto.sent.length, 1)
})
test('Initialization restores once, saved snapshots do not reconnect, browser has no MCP context', async () => {
  const h = await harness()
  await Promise.all([h.api.initializeMcp(), h.api.initializeMcp()]); assert.equal(h.refreshes(), 1)
  assert.match(h.api.mcpContextLines().content, /\[Workspace MCP available\]/)
  const saved = await harness(); saved.api.updateMcpSnapshot({ servers: [], tools: [], errors: [] }); await saved.api.initializeMcp(); assert.equal(saved.refreshes(), 0)
  const web = await harness({ desktop: false }); await web.api.initializeMcp(); assert.equal(web.api.mcpContextLines(), null); assert.equal(web.refreshes(), 0)
})
test('Initialization retries after a transient failure', async () => {
  const h = await harness({ refreshFailures: 1 })
  await h.api.initializeMcp()
  assert.equal(h.refreshes(), 1)
  assert.match(h.api.mcpContextLines().content, /MCP configuration error/)
  await h.api.initializeMcp()
  assert.equal(h.refreshes(), 2)
  assert.doesNotMatch(h.api.mcpContextLines().content, /MCP configuration error/)
})
test('Bridge preserves previous handlers and posts the MCP result', async () => {
  const h = await harness(); h.api.enableMcpToolBridge()
  h.handler()({ tool_id: 'personal_memory', args: {} }); assert.equal(h.posts[0][0], 'previous')
  h.handler()({ request_id: 'r', tool_id: 'discover_mcp', args: {} })
  await new Promise((resolve) => setImmediate(resolve)); assert.equal(h.posts[1][0], 'r'); assert.equal(h.posts[1][1].servers[0].name, 'fixture')
})
