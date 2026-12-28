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

test('segmented loop guard permits a copied old span only with explicit opt-in', async () => {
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

test('chunking across </think>, reordered JSON fields, and write calls with repeated blocks succeed', async () => {
  const reordered = '>Reorder fields.</think><tool_call>' +
    JSON.stringify({ name: 'edit', arguments: { new_string: replacement, old_string: span, file_path: 'sum.js' } })
  const writeCall = '>Write file.</think><tool_call>' +
    JSON.stringify({ name: 'write', arguments: { file_path: 'sum.js', content: span + '\n// copy\n' + span } })
  for (const text of [reordered, writeCall]) {
    const closeIdx = text.indexOf('</think>')
    for (const split of [closeIdx + 2, closeIdx + 5, closeIdx + 8, Math.floor(text.length / 2)]) {
      let emitted = ''
      const result = await readCompletionStream(
        sse([text.slice(0, split), text.slice(split) + '</tool', '_call>ignored']),
        data => data as { delta: string },
        { ...enabled, onDelta: part => { emitted += part }, abort() {} },
      )
      assert.equal(result.finish, 'stop')
      assert.equal(result.text, text)
      assert.equal(emitted, text)
    }
  }
})

test('genuine loops in <think> or after </think> still trip, and server caps/logprobs survive', () => {
  const thinkLoop = '>' + 'I should check the file again. '.repeat(80) + '</think><tool_call>{}'
  assert.equal(finishCompletion({ text: thinkLoop, finish: 'stop' }, enabled).finish, 'length')

  const actionLoop = 'repeat this text '.repeat(40)
  for (const text of [call(actionLoop), call(span, actionLoop)]) {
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

test('resumes keep segmented guard, needsClose uses action guard, and non-open-think keeps default', async () => {
  const flags: (boolean | 'action' | undefined)[] = []
  const config = { ...DEFAULT_HARNESS, thinking: 'full' as const, editLoopGuard: true }
  const generator = {
    async generate(request: GenerateRequest) {
      flags.push(request.editLoopGuard)
      if (flags.length === 1) return { text: '>See ', finish: 'stop' as const, stop: '</tool_call>' }
      if (flags.length === 2) return { text: 'more thought without closing', finish: 'length' as const }
      return { text: request.prompt.endsWith('<think') ? '>OK</think>Done.' : '<tool_call>{"name":"edit","arguments":{"file_path":"sum.js","old_string":"a","new_string":"b"}}', finish: 'stop' as const }
    },
  }
  const base = { history, tools, config, generator }
  await decideStep(base)
  assert.deepEqual(flags, [true, true, 'action'])
  await decideStep({ ...base, config: { ...config, thinking: 'auto' } })
  assert.deepEqual(flags, [true, true, 'action', undefined])
})

test('segmented cuts keep the same prefix across SSE, JSON, whitespace and later stops', async () => {
  for (const prefix of ['>ok</think>' + 'abcdefg \t\n'.repeat(47) + 'abcdefg ', '>' + 'a'.repeat(790)]) {
    const text = prefix + 'more text</tool_call>'
    const token = { token: prefix, logprob: -1 }
    const result = finishCompletion({ text, tokenLogprobs: [token, { token: 'more', logprob: -2 }] }, enabled)
    assert.equal(result.finish, 'length')
    assert.equal(result.stop, undefined)
    assert.deepEqual(result.tokenLogprobs, [token])
    assert.equal(result.text, prefix)
    for (const parts of [[text], text.split(''), [prefix.slice(0, -1), text.slice(prefix.length - 1)]]) {
      let emitted = ''
      const streamed = await readCompletionStream(sse(parts), data => data as { delta: string },
        { ...enabled, onDelta: part => { emitted += part }, abort() {} })
      assert.equal(streamed.finish, result.finish)
      assert.equal(streamed.text, result.text)
      assert.equal(emitted, result.text)
    }
  }
})

test('quoted tag examples stay in thinking and later JSON literals stay in the action', async () => {
  const text = '>Example "</think>" and "literal </think> inside" ' + span + span + '</think>Done'
  for (const parts of [[text], text.split('')]) {
    const result = await readCompletionStream(sse(parts), data => data as { delta: string }, { ...enabled, abort() {} })
    assert.equal(result.finish, 'length')
  }
  const action = call('</think>' + span, span).replace('Change', "I'll change")
  assert.equal(finishCompletion({ text: action, finish: 'stop' }, enabled).finish, 'stop')
})

test('a final partial checkpoint includes held stop prefixes and does not depend on SSE boundaries', async () => {
  const text = '>ok</think>!' + 'abcdefg<'.repeat(48)
  const result = finishCompletion({ text, finish: 'stop' }, enabled)
  assert.equal(result.finish, 'length')
  assert.equal(result.text, text)
  const streamed = await readCompletionStream(sse(text.split('')), data => data as { delta: string },
    { ...enabled, abort() {} })
  assert.equal(streamed.finish, result.finish)
  assert.equal(streamed.text, text)
})

test('split surrogate pairs have the same loop cutoff without emitting a dangling high surrogate', async () => {
  for (const text of ['>' + '😀'.repeat(850), '>ok</think>!' + 'a😀bcd😀'.repeat(60)]) {
    const result = finishCompletion({ text, finish: 'stop' }, enabled)
    const streamed = await readCompletionStream(sse(text.split('')), data => data as { delta: string },
      { ...enabled, abort() {} })
    assert.equal(result.finish, 'length')
    assert.equal(streamed.finish, 'length')
    assert.equal(streamed.text, result.text)
    assert.equal(result.text, Buffer.from(result.text).toString())
  }
})

test('action mode permits post-close edit spans and catches numbered counter loops in prose/bash', () => {
  const postCloseEdit = '<tool_call>' + JSON.stringify({
    name: 'edit',
    arguments: { file_path: 'sum.js', old_string: span, new_string: replacement },
  })
  assert.equal(finishCompletion({ text: postCloseEdit, finish: 'stop' }, options).finish, 'length')
  assert.equal(finishCompletion({ text: postCloseEdit, finish: 'stop' }, { ...options, editLoopGuard: 'action' }).finish, 'stop')

  const proseCounter = '>ok</think>' + Array.from({ length: 40 }, (_, i) => `Root cause ${i + 1}: constraint violation detected.\n`).join('')
  assert.equal(finishCompletion({ text: proseCounter, finish: 'stop' }, enabled).finish, 'length')

  const bashCounter = '>ok</think><tool_call>' + JSON.stringify({
    name: 'bash',
    arguments: { command: Array.from({ length: 40 }, (_, i) => `curl -s http://127.0.0.1:8080/proxy/${i + 1}\n`).join('') },
  })
  assert.equal(finishCompletion({ text: bashCounter, finish: 'stop' }, enabled).finish, 'length')
})
