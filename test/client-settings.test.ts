import { change, saveChanges, type ConfigFormLike } from '../src/client/settings-form.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

interface Client {
  inject: string[]
  apply(ctx: object): void
}

function loadClient(): Client {
  let client!: Client
  const loader = { load({ factory }: { factory: (require: NodeRequire) => Client }) {
    const load = createRequire(import.meta.url)
    // Registration only. Native components are supplied by the browser module loader.
    client = factory(Object.assign((id: string) => id === '@deepseek-ai/dsh-client-ui-primitives/client' ? {} : load(id), load))
  } }
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: loader },
  })
  return client
}

for (const key of ['remote.settings', 'remote:settings', 'no-remote']) {
  test(`client registers once with only ${key} using the shared config form`, async () => {
    const client = loadClient()
    const ids: string[] = []
    const form = { getSnapshot: () => ({ revision: 7 }) }
    const enabled = key === 'remote:settings' ? { getSnapshot: () => false } : undefined
    const run = (fn: () => unknown) => fn()
    const ctx = {
      ...(key === 'no-remote' ? {} : { [key]: {}, remote: {} }),
      configForms: {
        developerTools: enabled ? { enabled } : undefined,
        get: () => form,
        whileServed: (_names: string[], fn: () => unknown) => run(fn),
      },
      slots: {
        inject: (_name: string, fn: () => unknown) => run(fn),
        register(slot: { id: string, inject(): { form: typeof form; preference?: unknown } }) {
          ids.push(slot.id)
          if (slot.id === 'rwkv') {
            const injected = slot.inject()
            assert.equal(injected.form, form)
            assert.equal(injected.preference, enabled)
          }
          return () => {}
        },
      },
      effect: run,
      inject(deps: string[], apply: (scope: object) => void) {
        if (deps.every(name => name in ctx)) apply(ctx)
      },
    }
    ctx.inject(client.inject, client.apply)
    assert.deepEqual(ids.sort(), ['rwkv', 'rwkv-trace'])
  })
}

function mockForm(overrides: Partial<ConfigFormLike>): ConfigFormLike {
  return {
    getSnapshot: () => ({ status: 'ready', revision: 7, writable: true, value: {} }),
    subscribe: () => () => {},
    set: async () => assert.fail('unexpected single-field write'),
    ...overrides,
  }
}

const edits = [change('maxSteps', 10), change('guards', true)]
test('one atomic mutation uses the edit revision and a refusal is never replayed', async () => {
  const calls: unknown[] = []
  const form = mockForm({ mutate: async (ops, revision) => {
    calls.push([ops, revision])
    return false
  } })
  assert.match(await saveChanges(form, edits, 7), /保存失败/)
  assert.deepEqual(calls, [[[
    { op: 'set', path: ['maxSteps'], value: 10 },
    { op: 'set', path: ['guards'], value: true },
  ], 7]])
})

test('stale drafts and unchanged forms do not write', async () => {
  let writes = 0
  const form = mockForm({ mutate: async () => { writes++; return true } })
  assert.match(await saveChanges(form, edits, 6), /重新打开/)
  assert.equal(await saveChanges(form, [], 7), '')
  assert.equal(writes, 0)
  assert.equal(await saveChanges(form, edits, 7), '')
  assert.equal(writes, 1)
})

test('transport rejection stays unconfirmed and legacy partial saves are reported', async () => {
  const down = mockForm({ mutate: async () => { throw new Error('offline') } })
  assert.match(await saveChanges(down, edits, 7), /未能确认/)
  const legacy = mockForm({ set: async key => key === 'maxSteps' })
  assert.match(await saveChanges(legacy, edits, 7), /部分更改/)
})
