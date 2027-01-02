import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { installCompactionGuard } from '../src/native-compaction.ts'

const header = (provider: string) => ({ config: { provider, model: 'test' } })
const agent = (provider: string) => ({ session: { requestHeader: () => header(provider) } })

class Engine {
  calls: string[] = []
  async compactIfNeeded(_agent: object, trigger: string) { this.calls.push(trigger); return trigger }
  async compactPressure(a: object, _header: object) {
    this.calls.push('switch')
    return this.compactRegion(1, 2, a)
  }
  async compactNow(_agent: object) { this.calls.push('manual'); return 'manual' }
  async compactRegion(_start: number, _end: number, _agent: object) { this.calls.push('region'); return 'region' }
}

test('native compaction follows the destination route, including isolated services and reload', async () => {
  const ctx = new Context()
  ctx.provide('llm', {})
  const base = new Engine()
  ctx.provide('compaction', base)
  const fiber = ctx.plugin({ apply(scope: Context) {
    installCompactionGuard(scope, ['rwkv', 'custom'])
  } })
  await fiber
  const isolated = ctx.isolate('compaction', Symbol('preset'))
  const preset = new Engine()
  const dispose = isolated.provide('compaction', preset)
  for (const engine of [base, preset]) {
    const rwkv = agent('rwkv')
    const other = agent('other')
    assert.equal(await engine.compactIfNeeded(rwkv, 'pressure'), null)
    assert.equal(await engine.compactIfNeeded(agent('custom'), 'context-overflow'), null)
    assert.equal(await engine.compactNow({ options: { provider: 'rwkv' } }), null)
    assert.equal(await engine.compactPressure(other, header('rwkv')), null)
    await assert.rejects(engine.compactRegion(1, 2, rwkv), /RWKV/)
    assert.deepEqual(engine.calls, [])
    assert.equal(await engine.compactPressure(rwkv, header('other')), 'region')
    assert.equal(await engine.compactIfNeeded(other, 'pressure'), 'pressure')
    assert.equal(await engine.compactIfNeeded(other, 'context-overflow'), 'context-overflow')
    assert.equal(await engine.compactNow(other), 'manual')
    assert.deepEqual(engine.calls, ['switch', 'region', 'pressure', 'context-overflow', 'manual'])
  }
  const unrelated = ctx.isolate('llm').isolate('compaction')
  unrelated.provide('llm', {})
  const independent = new Engine()
  unrelated.provide('compaction', independent)
  assert.equal(await independent.compactIfNeeded(agent('rwkv'), 'pressure'), 'pressure')
  await dispose()
  assert.equal(preset.compactNow, Engine.prototype.compactNow)
  await fiber.dispose()
  assert.equal(base.compactIfNeeded, Engine.prototype.compactIfNeeded)
})
