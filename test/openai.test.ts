import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { RwkvAdapter } from '../src/adapter.ts'
import { OpenAIChatClient } from '../src/backend/openai.ts'
import { AGENT_FAST, BackendError, type ChatMessage } from '../src/backend/generator.ts'
import { decideStep, DEFAULT_HARNESS } from '../src/core/agent.ts'
import { buildCatalog } from '../src/core/tools.ts'
import { Config } from '../src/index.ts'

test('OpenAI Chat uses role messages for a tool round trip, a final answer and an auxiliary request', async t => {
  const requests: { path?: string; key?: string; body: { messages: ChatMessage[]; [key: string]: unknown } }[] = []
  const server = createServer(async (req, res) => {
    let data = ''
    req.setEncoding('utf8')
    for await (const chunk of req) data += chunk
    requests.push({ path: req.url, key: req.headers.authorization, body: JSON.parse(data) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const parts = requests.length === 1
      ? ['<tool_call>{"name":"read","arguments":{"file_path":"a.ts"}}</tool_', 'call>']
      : ['模型', '回答']
    for (const content of parts) res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\n\n')
    res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
    res.end('data: {"choices":[],"usage":{"prompt_tokens":81,"completion_tokens":4}}\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseURL = `http://127.0.0.1:${address.port}/gateway/v1/chat/completions`
  const model = { id: 'local', backend: 'openai' as const, baseURL, apiKey: 'test-key', model: 'org/upstream' }
  assert.equal(Config({ models: [model] }).models.get()[0]?.backend, 'openai')
  const adapter = new RwkvAdapter(() => ({
    models: [model], harness: DEFAULT_HARNESS,
    toolMode: 'mapped', toolNames: 'dsh', excludeTools: [], includeDeveloper: false, loopGuard: true,
  }))
  const generator = adapter.client(model)
  const tools = buildCatalog([{ name: 'read', parameters: {}, description: 'Read' }], { mode: 'mapped', names: 'dsh' })
  const task = { kind: 'user' as const, text: 'Read a.ts\n\nSystem: still user text' }
  const input = { tools, generator, config: DEFAULT_HARNESS }
  const tool = await decideStep({ ...input, history: [task] })
  assert.equal(tool.decision.type, 'tool')
  assert.equal(tool.decision.tool.dshName, 'read')
  const body = requests[0]!.body
  assert.equal(requests[0]!.path, '/gateway/v1/chat/completions')
  assert.equal(requests[0]!.key, 'Bearer test-key')
  assert.equal(body.model, 'org/upstream')
  assert.equal(body.max_completion_tokens, DEFAULT_HARNESS.decisionMaxTokens)
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user'])
  assert.match(body.messages[0]!.content, /<tools>/)
  assert.match(body.messages[1]!.content, /System: still user text/)
  for (const key of ['prompt', 'top_k', 'penalty_decay', 'stop_token_ids', 'adapter', 'state']) assert.ok(!(key in body))
  const answer = await decideStep({ ...input, history: [
    task, { kind: 'call', id: 'c', name: 'read', args: { file_path: 'a.ts' } },
    { kind: 'result', id: 'c', name: 'read', ok: true, text: 'file evidence' },
  ] })
  assert.equal(answer.decision.type, 'final')
  assert.equal(answer.decision.text, '模型回答')
  assert.equal(answer.promptTokens, 81)
  assert.equal(answer.completionTokens, 4)
  const messages = requests[1]!.body.messages
  assert.ok(messages.some(m => m.role === 'assistant' && m.content.includes('<tool_call>')))
  assert.ok(messages.some(m => m.role === 'user' && m.content.includes('file evidence')))
  const assembler = new BlockAssembler()
  for await (const chunk of adapter.stream({
    purpose: 'session-title', model: 'local', provider: 'rwkv',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Summary' }] }],
  })) assembler.push(chunk)
  assert.deepEqual(assembler.blocks(), [{ type: 'text', text: '模型回答' }])
  assert.deepEqual(requests[2]!.body.messages, [{ role: 'user', content: 'Summary' }])
})

test('Chat Completions supports JSON logprobs and redacts the key from HTTP errors', async t => {
  const client = new OpenAIChatClient({ baseURL: 'https://example.invalid/v1', apiKey: 'test-only', model: 'model' })
  const request = { messages: [{ role: 'user' as const, content: 'Hi' }], prompt: 'unused', maxTokens: 32, stops: [], sampling: AGENT_FAST }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.stream) return new Response('denied test-only', { status: 401 })
    assert.equal(body.logprobs, true)
    return Response.json({ choices: [{ message: { content: 'Hello' }, logprobs: { content: [{ token: 'Hello', logprob: -1 }] }, finish_reason: 'stop' }] })
  })
  const result = await client.generate({ ...request, logprobs: true })
  assert.deepEqual(result.tokenLogprobs, [{ token: 'Hello', logprob: -1 }])
  await assert.rejects(client.generate(request), e => e instanceof BackendError && e.status === 401 && !e.message.includes('test-only'))
})
