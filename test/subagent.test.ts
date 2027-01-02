import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { Config } from '../src/index.ts'
import { installSubagent } from '../src/subagent.ts'

const first = { id: 'first', backend: 'openai' as const, baseURL: 'http://localhost', model: 'upstream-name' }
const second = { ...first, id: 'default' }

test('rwkv_agent follows live local ID selection and disappears when disabled or missing', async () => {
  const root = new Context()
  type Tool = { name: string; execute: (args: object, exec: object) => Promise<unknown> }
  const registry = new Map<string, Tool>()
  const starts: { agentOptions: { model: string; provider: string }; agentPreset: string }[] = []
  const spawn = { name: 'spawn', continuable: true, capabilities: { agentOptions: true, agentPreset: true, depthLimit: true } }
  const provide = (name: string, value: unknown) => root.provide(name as never, value as never)
  provide('tools', { register(tool: Tool) {
    assert.ok(!registry.has(tool.name))
    registry.set(tool.name, tool)
    return () => { registry.delete(tool.name) }
  } })
  provide('subagents', {
    resolveMaxDepth: () => 1, getProvider: () => spawn,
    startActivation: (request: typeof starts[number]) => { starts.push(request); return { name: 'child' } },
  })
  provide('agentPresets', {})
  provide('systemPrompt', { context() {}, getContextOrder: () => 0 })
  const config = Config({ models: [first, second] })
  assert.equal(config.exposeAsSubagent.get(), true)
  let enabled = true
  let id = ''
  let models = [first, second]
  const owner = root.plugin((ctx: Context) => installSubagent(ctx, {
    ...config, models: { get: () => models }, exposeAsSubagent: { get: () => enabled }, subagentModelId: { get: () => id },
  }))
  await owner
  const refresh = async () => {
    owner.ctx.emit('loader/volatile-update', [['models']])
    await setImmediate()
  }
  const call = async (expected: string) => {
    const tool = registry.get('rwkv_agent')
    assert.ok(tool)
    await tool.execute({ prompt: 'Inspect the file', description: 'inspect' }, {
      agent: { model: { current: () => ({ provider: 'other', model: 'main' }) } }, signal: new AbortController().signal,
    })
    assert.equal(starts.at(-1)?.agentPreset, 'rwkv')
    assert.equal(starts.at(-1)?.agentOptions.model, expected)
    assert.equal(starts.at(-1)?.agentOptions.provider, 'rwkv')
  }
  try {
    await setImmediate()
    await call('default')
    id = first.id
    await refresh()
    await call('first')
    enabled = false
    await refresh()
    assert.equal(registry.size, 0)
    enabled = true
    models = [second]
    await refresh()
    assert.equal(registry.size, 0)
    models = [first]
    await refresh()
    await call('first')
    id = ''
    models = []
    await refresh()
    assert.equal(registry.size, 0)
    models = [first]
    await refresh()
    await call('first')
  } finally {
    await owner.dispose()
  }
  assert.equal(registry.size, 0)
})
