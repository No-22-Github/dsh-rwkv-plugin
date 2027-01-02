import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Context } from '@deepseek-ai/cordis'
import * as Subagent from '@deepseek-ai/dsh-tool-subagent'
import type { Config } from './index.ts'
import { selectSubagentModel } from './core/subagent-model.ts'

// Let Cordis own tool, prompt guidance and provider lifecycle together. The
// optional child stays dormant in profiles without the host's preset service.
const delegate = {
  name: 'rwkv-delegation',
  inject: [...Subagent.inject, 'agentPresets'],
  apply(ctx: Context, model: string) {
    if (!model) return
    Subagent.apply(ctx, {
      provider: 'spawn', toolName: 'rwkv_agent', agentPreset: 'rwkv',
      agentOptions: { provider: 'rwkv', model },
    })
  },
}

interface ChildFiberLike {
  update(config: string, noSave?: boolean): unknown
}

// Cordis 4.3+ deprecates `ctx.plugin()` in favor of `ctx.use()`. Check `'use' in ctx`
// first so older Cordis context proxies do not throw on an undeclared property read.
function mountDelegate(ctx: Context, model: string): ChildFiberLike {
  if ('use' in ctx) {
    const use = (ctx as unknown as { use?: (plugin: typeof delegate, config: string) => ChildFiberLike }).use
    if (typeof use === 'function') return use(delegate, model)
  }
  return ctx.plugin(delegate, model)
}

export function installSubagent(ctx: Context, config: Config): void {
  if (!config.providers.includes('rwkv')) return
  const target = () => config.exposeAsSubagent.get()
    ? selectSubagentModel(config.models.get(), config.subagentModelId.get()) ?? ''
    : ''
  let model = target()
  const child = mountDelegate(ctx, model)
  ctx.on('loader/volatile-update', () => {
    const next = target()
    if (next === model) return
    model = next
    void child.update(next, true)
  })
}
