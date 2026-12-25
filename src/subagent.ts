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

export function installSubagent(ctx: Context, config: Config): void {
  if (!config.providers.includes('rwkv')) return
  const target = () => config.exposeAsSubagent.get()
    ? selectSubagentModel(config.models.get(), config.subagentModelId.get()) ?? ''
    : ''
  let model = target()
  const child = ctx.plugin(delegate, model)
  ctx.on('loader/volatile-update', () => {
    const next = target()
    if (next === model) return
    model = next
    void child.update(next, true)
  })
}
