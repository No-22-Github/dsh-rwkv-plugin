import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finishCompletion, readCompletionStream } from '../src/backend/stream.ts'
import type { GenerateRequest } from '../src/backend/generator.ts'
import { LightningClient } from '../src/backend/lightning.ts'
import { IRWKVClient } from '../src/backend/irwkv.ts'
import { decideStep, DECISION_STOPS, DEFAULT_HARNESS } from '../src/core/agent.ts'
import { buildCatalog } from '../src/core/tools.ts'

// A small change near the end of a long unique span. The replacement
// legitimately repeats >768 overlapping 24-grams from the original.
const span = Array.from({ length: 72 }, (_, i) => 'let count_' + i + ' = ' + (i * 127) + '\n').join('')
const replacement = span + 'return count_71\n'
const call = (oldText = span, newText = replacement) => '>Change the end.</think><tool_call>' +
  JSON.stringify({ name: 'edit', arguments: { file_path: 'sum.js', old_string: oldText, new_string: newText } })
const options = { stops: DECISION_STOPS, maxTokens: 8192, loopGuard: true }
const enabled = { ...options, editLoopGuard: true }

function sse(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const delta of parts) controller.enqueue(encoder.encode('data: ' + JSON.stringify({ delta }) + '\n\n'))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
}

test('edit guard permits a copied old span only with explicit opt-in', async () => {
  const stream = (active: boolean) => readCompletionStream(
    sse((call() + '</tool_call>').split('')), chunk => chunk as { delta: string },
    { ...options, ...active ? { editLoopGuard: true } : {}, abort() {} },
  )
  const before = await stream(false)
  assert.equal(before.finish, 'length')
  assert.ok(before.text.length < call().length)
  const after = await stream(true)
  assert.equal(after.finish, 'stop')
  assert.equal(after.stop, '</tool_call>')
  assert.equal(after.text, call())
  const payload = { text: call(), finish: 'stop' }
  assert.equal(finishCompletion(payload, options).finish, 'length')
  assert.equal(finishCompletion(payload, enabled).finish, 'stop')
})

test('chunking, escaped field names inside old text and JSON whitespace preserve the same cut', async () => {
  const oldText = '"new_string":"\\path" 🚀 ' + span
  const text = call(oldText, oldText + 'more').replace(',"new_string":', ',\n  "new_string"\t: ')
  const boundary = text.indexOf('"new_string"\t')
  assert.ok(boundary > 0)
  for (const index of [1, 8, text.indexOf('\\"') + 1, text.indexOf('🚀') + 1, boundary, boundary + 5, boundary + 16, text.length]) {
    let emitted = ''
    const result = await readCompletionStream(
      sse([text.slice(0, index), text.slice(index) + '</tool', '_call>ignored']),
      data => data as { delta: string },
      { ...enabled, onDelta: part => { emitted += part }, abort() {} },
    )
    assert.equal(result.finish, 'stop')
    assert.equal(result.text, text)
    assert.equal(emitted, text)
  }
})

test('other calls, invalid escapes, ambiguous prefixes and quoted examples still trip', () => {
  for (const text of [
    call().replace('"edit"', '"write"'),
    call().replace('"edit"', '"edit","name":"edit"'),
    call().replace('"sum.js"', '""'),
    call().replace('"sum.js"', '"a\\x"'),
    call().replace('"sum.js"', '["sum.js"]'),
    call().replace('"old_string"', '"wrong"'),
    call().replace('"new_string"', '"other"'),
    call().replace('<tool_call>', 'Here is an example <tool_call>'),
    call().replace('</think>', ''),
    call().replace('>Change', '<think>Change'),
    call().replace('>Change', '><think>Change'),
    '>Quoted.</think><tool_call>' + JSON.stringify({ name: 'write', arguments: { content: call() } }),
  ]) {
    const payload = { text, finish: 'stop' }
    assert.equal(finishCompletion(payload, options).finish, 'length')
    assert.deepEqual(finishCompletion(payload, enabled), finishCompletion(payload, options))
  }
})

test('genuine loops on either side, server caps, stops and logprob alignment survive', () => {
  const loop = 'repeat this text '.repeat(150)
  for (const text of [call(loop), call(span, loop), call(span, replacement + replacement)]) {
    assert.equal(finishCompletion({ text, finish: 'stop' }, enabled).finish, 'length')
    assert.equal(finishCompletion({ text, finish: 'stop' }, { ...enabled, loopGuard: false }).finish, 'stop')
  }
  assert.equal(finishCompletion({ text: call(), finish: 'length' }, enabled).finish, 'length')
  assert.equal(finishCompletion({ text: call(), finish: 'stop', completionTokens: 8192 }, enabled).finish, 'length')
  const token = { token: call(), logprob: -0.25 }
  const result = finishCompletion({
    text: call() + '</tool_call>remainder',
    tokenLogprobs: [token, { token: '</tool_call>remainder', logprob: -1 }],
  }, enabled)
  assert.equal(result.text, call())
  assert.equal(result.finish, 'stop')
  assert.deepEqual(result.tokenLogprobs, [token])
})

const tools = buildCatalog([{
  name: 'edit', description: '',
  parameters: { properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } },
}], { mode: 'mapped', names: 'dsh' })
const history = [{ kind: 'user', text: 'Update sum.js.' }] as const

test('native backends run a complete edit with identical wire requests and unchanged tool arguments', async t => {
  const bodies: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    bodies.push(String(init.body))
    const lightning = url.endsWith('/batch/completions')
    const chunks = (call() + '</tool_call>').match(/.{1,7}/gs)!
    const payload = chunks.map(text => {
      const choice = lightning ? { delta: { content: text } } : { text }
      return 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n'
    }).join('')
    return new Response(payload + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  for (const Client of [LightningClient, IRWKVClient]) {
    const generator = new Client({ baseURL: 'https://example.invalid', model: 'test' })
    const base = { ...DEFAULT_HARNESS, thinking: 'full' as const, protocolRetries: 0 }
    const retry = await decideStep({ history, tools, generator, config: base })
    assert.equal(retry.decision.type, 'final')
    const result = await decideStep({ history, tools, generator, config: { ...base, editLoopGuard: true } })
    assert.equal(result.generations, 1)
    assert.equal(result.decision.type, 'tool')
    if (result.decision.type === 'tool') {
      assert.equal(result.decision.tool.name, 'edit')
      assert.deepEqual(result.decision.args, { file_path: 'sum.js', old_string: span, new_string: replacement })
    }
    assert.equal(bodies.at(-1), bodies.at(-2))
    assert.ok(!bodies.at(-1)?.includes('editLoopGuard'))
  }
  assert.equal(bodies.length, 4)
})

test('forced answers, thought resumes, missing edit tools and other thinking modes keep the original guard', async () => {
  const flags: (boolean | undefined)[] = []
  const config = { ...DEFAULT_HARNESS, thinking: 'full' as const, editLoopGuard: true }
  const generator = {
    async generate(request: GenerateRequest) {
      flags.push(request.editLoopGuard)
      if (flags.length === 1) return { text: '>See ', finish: 'stop' as const, stop: '</tool_call>' }
      return { text: request.prompt.endsWith('<think') ? '>OK</think>Done.' : 'OK</think>Done.', finish: 'stop' as const }
    },
  }
  const base = { history, tools, config, generator }
  await decideStep(base)
  assert.deepEqual(flags, [true, undefined])
  await decideStep({ ...base, config: { ...config, maxSteps: 0 } })
  await decideStep({ ...base, tools: [] })
  await decideStep({ ...base, config: { ...config, thinking: 'auto' } })
  assert.deepEqual(flags, [true, undefined, undefined, undefined, undefined])
})
