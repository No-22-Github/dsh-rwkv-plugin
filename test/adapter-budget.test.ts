import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RwkvAdapter } from '../src/adapter.ts'
import { DEFAULT_HARNESS } from '../src/core/agent.ts'
import type { GenerateRequest } from '../src/backend/generator.ts'

function fixture() {
  const requests: GenerateRequest[] = []
  const adapter = new RwkvAdapter(() => ({
    models: [{ id: 'test', model: 'test', backend: 'lightning', baseURL: 'http://localhost' }],
    harness: DEFAULT_HARNESS, toolNames: 'dsh', toolMode: 'mapped', excludeTools: [],
    includeDeveloper: false, loopGuard: true,
  }))
  adapter.client = () => ({
    async generate(request) {
      requests.push(request)
      return { text: 'Done.', finish: 'stop' }
    },
  })
  const request = (maxTokens?: number, purpose?: string) => Object.freeze({
    provider: 'rwkv', model: 'test', maxTokens, purpose,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'User input' }] }],
  } as Parameters<RwkvAdapter['stream']>[0])
  async function run(cap?: number, fitted?: number, purpose?: string) {
    const dispatch = () => adapter.stream(request(fitted ?? cap, purpose))
    const stream = fitted === undefined ? dispatch() : adapter.withRequestBudget(request(cap, purpose), dispatch)
    for await (const _ of stream) { /* Drain the stream. */ }
  }
  return { requests, run }
}

test('RWKV keeps the pre-fit request and model input, including implicit defaults', async () => {
  for (const cap of [undefined, 8192, 3072, 512, 16384]) {
    const { requests, run } = fixture()
    await run(cap)
    const baseline = requests.splice(0)
    assert.ok(baseline.length > 0)
    await run(cap, Math.min(cap ?? 8192, 1024))
    assert.deepEqual(requests, baseline)
  }
})

test('concurrent streams have independent caps and auxiliary calls keep the host cap', async () => {
  const { requests, run } = fixture()
  await Promise.all([run(2500, 1024), run(4600, 1024)])
  assert.deepEqual([...new Set(requests.map(r => r.maxTokens))].sort(), [2500, 4600])
  requests.length = 0
  await run(8192, 1024, 'session-title')
  assert.equal(requests[0]?.maxTokens, 1024)
  await run(500)
  assert.equal(requests.at(-1)?.maxTokens, 500)
})
