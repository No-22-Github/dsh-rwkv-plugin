import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import test from 'node:test'
import type { GenerateRequest, GenerateResult, Generator, Mount } from '../src/backend/generator.ts'
import { LightningClient } from '../src/backend/lightning.ts'
import { DEFAULT_HARNESS } from '../src/core/agent.ts'
import {
  CardError,
  parseCardFile,
  renderCatalogForRouter,
  resolveCatalog,
  unavailableCards,
  type CapabilityCard,
  type ServerInventory,
} from '../src/core/cards.ts'
import { directiveMount, parseDirectives } from '../src/core/directives.ts'
import {
  applyRouteResult,
  dispatchRoute,
  isFillerMessage,
  recordKeptMessage,
  userWords,
} from '../src/core/dispatch.ts'
import { InventoryCache } from '../src/core/inventory.ts'
import { mountedStep, withMount } from '../src/core/mounted-step.ts'
import { routeCapability, routeOrDecline } from '../src/core/router.ts'
import { CATALOG_ROUTE, handleServerRoute } from '../src/routes.ts'

const CARDS: CapabilityCard[] = [
  {
    id: 'svg-graphics',
    name: 'SVG graphics',
    description: 'Generate SVG vector illustrations when the user asks to draw a picture or icon.',
    tags: ['svg', 'draw', 'icon'],
    mount: { adapterId: 'svg-g1m', adapterScale: 0.8 },
    system: 'Output valid SVG markup only.',
  },
  {
    id: 'tables',
    name: 'Markdown tables',
    description: 'Format structured data as clean Markdown tables.',
    tags: ['table', 'markdown'],
    mount: { stateId: 'state-tables', adapterId: 'tables-v1' },
  },
]

const FULL_INVENTORY: ServerInventory = {
  stateIds: ['state-tables'],
  adapterIds: ['svg-g1m', 'tables-v1'],
}

function scriptedGenerator(replies: readonly string[]): {
  generator: Generator
  seen: GenerateRequest[]
} {
  const seen: GenerateRequest[] = []
  let index = 0
  return {
    seen,
    generator: {
      async generate(request: GenerateRequest): Promise<GenerateResult> {
        seen.push(request)
        const text = replies[index++] ?? 'Done.'
        return { text, finish: 'stop', promptTokens: 40, completionTokens: 12 }
      },
    },
  }
}

test('cards: parseCardFile validates schema, supports snake_case mount keys, and rejects duplicates', () => {
  const parsed = parseCardFile({
    version: 1,
    cards: [
      {
        id: 'svg',
        name: 'SVG',
        description: 'Draw SVG graphics',
        mount: { adapter_id: 'svg-a1', adapter_scale: 0.5, state_id: 's1' },
      },
    ],
  })
  assert.equal(parsed.length, 1)
  assert.deepEqual(parsed[0]?.mount, { stateId: 's1', adapterId: 'svg-a1', adapterScale: 0.5 })

  assert.throws(() => parseCardFile({
    version: 1,
    cards: [
      { id: 'dup', description: 'a', mount: { adapterId: 'a' } },
      { id: 'DUP', description: 'b', mount: { adapterId: 'b' } },
    ],
  }), CardError)

  const resolved = resolveCatalog(CARDS, { stateIds: [], adapterIds: ['svg-g1m'] })
  const { ready, text } = renderCatalogForRouter(resolved)
  assert.deepEqual(ready.map(card => card.id), ['svg-graphics'])
  assert.match(text, /svg-graphics/)
  assert.deepEqual(unavailableCards(resolved), [
    { id: 'tables', reason: 'not on the server: state:state-tables, adapter:tables-v1' },
  ])
})

test('directives: parses leading directives, clears empty values, and keeps unknown @path tokens', () => {
  const parsed = parseDirectives('@mount:svg-graphics @state: @scale:0.4 @src/index.ts draw a cat')
  assert.equal(parsed.text, '@src/index.ts draw a cat')
  assert.deepEqual(directiveMount(parsed.directives), {
    none: false,
    cardId: 'svg-graphics',
    stateId: '',
    adapterScale: 0.4,
  })

  const unmounted = parseDirectives('@unmount compute 2+2')
  assert.equal(unmounted.text, 'compute 2+2')
  assert.deepEqual(directiveMount(unmounted.directives), { none: true })

  // Mid-sentence @state: must never be stripped.
  const prose = parseDirectives('Please see @state:foo in the docs')
  assert.equal(prose.text, 'Please see @state:foo in the docs')
  assert.deepEqual(prose.directives, [])
})

test('dispatch: sticky decline re-routes on topic-shift and refreshEvery; filler short-circuits', () => {
  assert.equal(isFillerMessage('好的！'), true)
  assert.equal(isFillerMessage('嗯嗯嗯'), true)
  assert.equal(isFillerMessage('帮我画一只猫'), false)
  assert.equal(userWords('<system-reminder>cwd=/tmp</system-reminder>画一只猫'), '画一只猫')

  let state = applyRouteResult({}, { via: 'exit', routedOn: '你好请问你在吗' })
  assert.equal(state.declined, true)
  assert.equal(
    dispatchRoute({ state, policy: { onTopicShift: true, topicShiftThreshold: 0.05 }, text: '请帮我画一个SVG图标', available: ['svg-graphics'] }).trigger,
    'topic-shift',
  )

  state = recordKeptMessage(recordKeptMessage(state))
  assert.equal(
    dispatchRoute({ state, policy: { refreshEvery: 2 }, text: '继续', available: ['svg-graphics'] }).trigger,
    'retry',
  )
})

test('router: picks card, recovers top-level id, declines on none/filler, and degrades on error', async () => {
  const resolved = resolveCatalog(CARDS, FULL_INVENTORY)

  const filler = scriptedGenerator(['<tool_call>{"name":"mount_capability","arguments":{"id":"svg-graphics"}}</tool_call>'])
  const fillerResult = await routeCapability({
    task: '谢谢！',
    resolved,
    generator: filler.generator,
    config: DEFAULT_HARNESS,
  })
  assert.equal(fillerResult.via, 'filler')
  assert.equal(filler.seen.length, 0)

  // Top-level `id` recovery when the model omits the `arguments` wrapper.
  const topLevel = scriptedGenerator(['<tool_call>{"name":"mount_capability","id":"svg-graphics","reason":"draw icon"}</tool_call>'])
  const picked = await routeCapability({
    task: 'Draw an SVG icon of a cat',
    resolved,
    generator: topLevel.generator,
    config: DEFAULT_HARNESS,
  })
  assert.equal(picked.via, 'model')
  assert.equal(picked.card?.id, 'svg-graphics')
  assert.ok(picked.repairs.includes('id_lifted_to_top'))

  // Explicit decline via id: "none".
  const declined = scriptedGenerator(['<tool_call>{"name":"mount_capability","arguments":{"id":"none","reason":"ordinary chat"}}</tool_call>'])
  const noneResult = await routeCapability({
    task: 'What is the capital of France?',
    resolved,
    generator: declined.generator,
    config: DEFAULT_HARNESS,
  })
  assert.equal(noneResult.via, 'exit')
  assert.equal(noneResult.card, undefined)

  // Backend error degrades safely to via: 'failed'.
  const failing: Generator = {
    async generate(): Promise<GenerateResult> {
      throw new Error('connection refused')
    },
  }
  const failed = await routeOrDecline({
    task: 'Draw a circle',
    resolved,
    generator: failing,
    config: DEFAULT_HARNESS,
  })
  assert.equal(failed.via, 'failed')
  assert.equal(failed.card, undefined)
})

test('mountedStep: routes with bare mount, mounts chosen card with system override, and respects one-shot @unmount', async () => {
  const { generator, seen } = scriptedGenerator([
    '<tool_call>{"name":"mount_capability","arguments":{"id":"svg-graphics","reason":"user wants SVG"}}</tool_call>',
    '<svg><circle r="10"/></svg>',
  ])
  const result = await mountedStep({
    history: [{ kind: 'user', text: 'Draw a circle' }],
    task: 'Draw a circle',
    tools: [],
    config: DEFAULT_HARNESS,
    generator,
    cards: CARDS,
    inventory: FULL_INVENTORY,
    sessionState: {},
  })

  assert.equal(seen.length, 2)
  // Routing runs explicitly bare (`{}`) so model defaults cannot leak into routing.
  assert.deepEqual(seen[0]?.mount, {})
  // Task runs with the card's adapter + scale and its custom system override.
  assert.deepEqual(seen[1]?.mount, { adapterId: 'svg-g1m', adapterScale: 0.8 })
  assert.match(seen[1]?.prompt ?? '', /^System: Output valid SVG markup only\./)
  assert.equal(result.mount.cardId, 'svg-graphics')
  assert.equal(result.sessionState.cardId, 'svg-graphics')

  // One-shot @unmount bypasses routing, forces bare `{}` mount, and leaves sessionState intact.
  const second = scriptedGenerator(['4'])
  const unmounted = await mountedStep({
    history: [{ kind: 'user', text: '2 + 2' }],
    task: '2 + 2',
    tools: [],
    config: DEFAULT_HARNESS,
    generator: second.generator,
    cards: CARDS,
    inventory: FULL_INVENTORY,
    sessionState: result.sessionState,
    directive: { none: true },
  })
  assert.equal(second.seen.length, 1)
  assert.deepEqual(second.seen[0]?.mount, {})
  assert.equal(unmounted.sessionState.cardId, 'svg-graphics')
})

test('LightningClient: per-request mount overrides static config and `{}` clears it', async () => {
  const bodies: Record<string, unknown>[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  try {
    const client = new LightningClient({
      baseURL: `http://127.0.0.1:${address.port}`,
      model: 'rwkv7-2.9b',
      stateId: 'default-state',
      adapterId: 'default-adapter',
    })
    const reqBase: GenerateRequest = {
      prompt: 'User: hi\n\nAssistant:',
      maxTokens: 16,
      stops: ['\nUser:'],
      sampling: DEFAULT_HARNESS.sampling,
    }
    // 1. No mount override -> static defaults preserved.
    await client.generate(reqBase)
    // 2. Empty `{}` mount -> explicitly clears static defaults (bare base model).
    await withMount(client, {}).generate(reqBase)
    // 3. Explicit mount override -> sends adapter_id, adapter_scale, adapter_version.
    const custom: Mount = { adapterId: 'svg-g1m', adapterScale: 0.75, adapterVersion: 'v2' }
    await withMount(client, custom).generate(reqBase)

    assert.equal(bodies[0]?.state_id, 'default-state')
    assert.equal(bodies[0]?.adapter_id, 'default-adapter')

    assert.equal('state_id' in (bodies[1] ?? {}), false)
    assert.equal('adapter_id' in (bodies[1] ?? {}), false)

    assert.equal('state_id' in (bodies[2] ?? {}), false)
    assert.equal(bodies[2]?.adapter_id, 'svg-g1m')
    assert.equal(bodies[2]?.adapter_scale, 0.75)
    assert.equal(bodies[2]?.adapter_version, 'v2')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('InventoryCache tolerates missing /v1/state/list (404) when /v1/adapters succeeds', async () => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/v1/state/list') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":"not found"}')
      return
    }
    if (req.url === '/v1/adapters') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'svg-g1m' }, { id: 'neko-g1m' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  try {
    const cache = new InventoryCache({ baseURL: `http://127.0.0.1:${address.port}` })
    const inv = await cache.load()
    assert.deepEqual(inv, { stateIds: [], adapterIds: ['svg-g1m', 'neko-g1m'] })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('handleServerRoute serves GET /api/rwkv/catalog when capabilitySummary is supplied', async () => {
  const server = createServer(async (req, res) => {
    const handled = await handleServerRoute(req, res, {
      capabilitySummary: async modelId => ({ path: '/tmp/caps.json', modelId: modelId ?? null, cards: [] }),
    })
    if (!handled) {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}${CATALOG_ROUTE}?model=rwkv-2.9b`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { path: '/tmp/caps.json', modelId: 'rwkv-2.9b', cards: [] })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('client bundle: falls back to configForms.describe mirror when CSP keeps form in loading', () => {
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
  const prevWindow = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = {
    __ModuleLoader__: {
      load(spec: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
        loaded = spec
      },
    },
  }
  try {
    new Function(code)()
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWindow
  }
  assert.ok(loaded !== undefined)
  const stub = () => null
  const mod = loaded.factory(() => ({
    useState: stub,
    useEffect: stub,
    useCallback: stub,
    useId: stub,
    useRef: stub,
    useSyncExternalStore: stub,
    jsx: stub,
    jsxs: stub,
    Fragment: Symbol('Fragment'),
  })) as { apply: (ctx: unknown) => void }

  let mirrorState = {
    status: 'ready',
    view: {
      writable: true,
      namespaces: [{ ns: 'rwkv-llm', revision: 3, value: { models: [], catalogPath: '/caps.json' } }],
    },
  }
  const listeners = new Set<() => void>()
  let injectedForm: {
    getSnapshot: () => { status: string; value: unknown; revision: number | undefined; writable: boolean }
    subscribe: (fn: () => void) => () => void
  } | undefined

  mod.apply({
    configForms: {
      get: () => ({
        getSnapshot: () => ({ status: 'loading', value: undefined, revision: 3, writable: true }),
        subscribe: () => () => {},
        set: async () => true,
        unset: async () => true,
      }),
      describe: () => ({
        getSnapshot: () => mirrorState,
        subscribe: (fn: () => void) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }),
      whileServed: (_ns: readonly string[], fn: (served: ReadonlySet<string>) => () => void) => fn(new Set(['rwkv-llm'])),
    },
    slots: {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (opts: { id?: string; inject?: () => { form?: typeof injectedForm } }) => {
        if (opts.id === 'rwkv') injectedForm = opts.inject?.().form
        return () => {}
      },
    },
    effect: (fn: () => void) => fn(),
  })

  assert.ok(injectedForm !== undefined)
  const first = injectedForm.getSnapshot()
  const second = injectedForm.getSnapshot()
  assert.equal(first, second)
  assert.equal(first.status, 'ready')
  assert.equal(first.revision, 3)
  assert.equal(first.writable, true)
  assert.deepEqual(first.value, { models: [], catalogPath: '/caps.json' })

  let ticks = 0
  const unsub = injectedForm.subscribe(() => { ticks++ })
  mirrorState = {
    status: 'ready',
    view: {
      writable: true,
      namespaces: [{ ns: 'rwkv-llm', revision: 4, value: { models: [], catalogPath: '/updated.json' } }],
    },
  }
  for (const fn of listeners) fn()
  assert.equal(ticks, 1)
  const third = injectedForm.getSnapshot()
  assert.notEqual(third, first)
  assert.equal(third.revision, 4)
  assert.deepEqual(third.value, { models: [], catalogPath: '/updated.json' })
  unsub()
})
