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
    client = factory(createRequire(import.meta.url))
  } }
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: loader },
  })
  return client
}

for (const key of ['remote.settings', 'remote:settings']) {
  test(`client registers once with only ${key} and reports refused writes`, async () => {
    const client = loadClient()
    const ids: string[] = []
    let explain!: (field: string, value: unknown) => Promise<string>
    const run = (fn: () => unknown) => fn()
    const settings = { mutate: async (ns: string, _ops: unknown, revision: number) => {
      assert.equal(ns, 'rwkv-llm')
      assert.equal(revision, 7)
      return { ok: false, error: { message: 'refused' } }
    } }
    const ctx = {
      [key]: settings,
      remote: { settings },
      configForms: {
        get: () => ({ getSnapshot: () => ({ revision: 7 }) }),
        whileServed: (_names: string[], fn: () => unknown) => run(fn),
      },
      slots: {
        inject: (_name: string, fn: () => unknown) => run(fn),
        register(slot: { id: string, inject(): { explain: typeof explain } }) {
          ids.push(slot.id)
          if (slot.id === 'rwkv') explain = slot.inject().explain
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
    assert.equal(await explain('guards', true), 'refused')
  })
}
