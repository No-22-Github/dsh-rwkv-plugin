import { AsyncLocalStorage } from 'node:async_hooks'
import { Context } from '@deepseek-ai/cordis'
import { providerOfExec, type AgentLike } from './dsh-host.ts'

interface ServiceRegistryLike {
  readonly store: Record<symbol, { readonly name?: string; readonly value?: object; readonly ctx: Context } | undefined>
  _getImpl(name: string, strict?: boolean): unknown
}

const SERVICES_KEY = (Context as unknown as { readonly services?: symbol }).services

// Cordis 4.3+ exposes the service registry on `ctx[Context.services]` and
// deprecates `ctx.reflect`; keep the `ctx.reflect` fallback for older hosts.
function serviceRegistry(ctx: Context): ServiceRegistryLike {
  const record = ctx as unknown as Record<symbol, ServiceRegistryLike | undefined> & { readonly reflect: ServiceRegistryLike }
  return (SERVICES_KEY !== undefined ? record[SERVICES_KEY] : undefined) ?? record.reflect
}

type Method = (this: object, ...args: unknown[]) => unknown
const guards = new WeakMap<object, { routes: Set<readonly string[]>; restore(): void }>()
const switching = new AsyncLocalStorage<object>()

// DSH has no per-provider opt-out. Guard only the installed engine instance,
// before it can prune tools, reserve maintenance or persist a checkpoint.
function guard(engine: object, providers: readonly string[]): () => void {
  let entry = guards.get(engine)
  if (!entry) {
    const routes = new Set<readonly string[]>()
    const undo: Array<() => void> = []
    for (const key of ['compactIfNeeded', 'compactPressure', 'compactNow', 'compactRegion']) {
      const original: Method = Reflect.get(engine, key)
      if (typeof original !== 'function') continue
      const descriptor = Object.getOwnPropertyDescriptor(engine, key)
      const wrapped: Method = function (...args) {
        const agent = args[key === 'compactRegion' ? 2 : 0] as AgentLike
        // During a switch the durable header still names the old provider.
        // Older DSH versions also call compactRegion from compactPressure.
        const target = key === 'compactPressure'
          ? (args[1] as { config?: { provider?: string } })?.config?.provider
          : undefined
        const provider = target ?? providerOfExec({ agent })
        if (provider && [...routes].some(names => names.includes(provider))) {
          if (key !== 'compactRegion') return Promise.resolve(null)
          if (switching.getStore() !== agent) {
            return Promise.reject(new Error('RWKV manages its own context. Native compaction is disabled.'))
          }
        }
        if (target) return switching.run(agent, () => original.apply(this, args))
        return original.apply(this, args)
      }
      Object.defineProperty(engine, key, { configurable: true, writable: true, value: wrapped })
      undo.push(() => {
        if (Reflect.get(engine, key) !== wrapped) return
        if (descriptor) Object.defineProperty(engine, key, descriptor)
        else Reflect.deleteProperty(engine, key)
      })
    }
    entry = { routes, restore: () => undo.forEach(fn => fn()) }
    guards.set(engine, entry)
  }
  entry.routes.add(providers)
  return () => {
    entry.routes.delete(providers)
    if (!entry.routes.size) {
      entry.restore()
      guards.delete(engine)
    }
  }
}

export function installCompactionGuard(ctx: Context, providers: readonly string[]): void {
  // Presets can mount an isolated engine after the provider starts.
  const active = new Map<object, () => void>()
  function refresh() {
    const services = serviceRegistry(ctx)
    const store = services.store
    const current = new Set<object>()
    for (const key of Object.getOwnPropertySymbols(store)) {
      const impl = store[key]
      if (impl?.name !== 'compaction' || !impl.value) continue
      // Separate LLM registries may reuse the same provider name.
      if (serviceRegistry(impl.ctx)._getImpl('llm', false) !== services._getImpl('llm', false)) continue
      current.add(impl.value)
      if (!active.has(impl.value)) active.set(impl.value, guard(impl.value, providers))
    }
    for (const [engine, release] of active) {
      if (current.has(engine)) continue
      release()
      active.delete(engine)
    }
  }
  ctx.effect(() => {
    refresh()
    return () => { for (const release of active.values()) release() }
  }, 'rwkv-llm: native compaction')
  ctx.on('internal/service', name => { if (name === 'compaction') refresh() }, { global: true })
}
