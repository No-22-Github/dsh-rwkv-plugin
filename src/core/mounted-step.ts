// One DSH request with dynamic mounting: route the capability, mount it per
// request, then run the task on the mounted model with the original prompt.
//
// Pure module: no DSH runtime, testable against a mock Generator.

import { decideStep, type GenerationTrace, type HarnessConfig, type StepHooks, type StepInput, type StepResult } from './agent.ts'
import { resolveCatalog, type CapabilityCard, type ResolvedCard, type ServerInventory } from './cards.ts'
import { applyRouteResult, DEFAULT_ROUTE_POLICY, dispatchRoute, recordKeptMessage, type RoutePolicy, type SessionMountState } from './dispatch.ts'
import type { DirectiveMount } from './directives.ts'
import { routeOrDecline, type RouteDecision } from './router.ts'
import type { Generator, Mount } from '../backend/generator.ts'
import type { HistoryItem } from './policy.ts'
import type { WireTool } from './tools.ts'

/** Where a mounted capability came from, for the trace. */
export interface MountTrace {
  readonly cardId: string
  readonly trigger: string
  readonly reason: string
  readonly via: RouteDecision['via']
  readonly stateId?: string
  readonly adapterId?: string
  readonly adapterScale?: number
  readonly repairs: readonly string[]
  readonly generations: number
  readonly promptTokens: number
  readonly completionTokens: number
}

export interface MountedStepInput {
  readonly history: readonly HistoryItem[]
  /** Task text the router sees; the last user message, verbatim. */
  readonly task: string
  readonly tools: readonly WireTool[]
  readonly config: HarnessConfig
  readonly generator: Generator
  readonly cards: readonly CapabilityCard[]
  readonly inventory: ServerInventory
  readonly sessionState: SessionMountState
  readonly policy?: RoutePolicy
  readonly signal?: AbortSignal
  readonly sessionId?: string
  readonly cwd?: string
  readonly hooks?: StepHooks
  readonly systemHead?: string
  readonly onRouteTrace?: (trace: GenerationTrace) => void
  readonly onMountDecided?: (mount: MountTrace) => void
  readonly relay?: StepInput['relay']
  /** One-shot directive parsed from the user's message (`@mount:`, `@state:`, ...). */
  readonly directive?: DirectiveMount
  /** Optional mount used during the routing generation itself. */
  readonly routerMount?: Mount
}

export interface MountedStepResult extends StepResult {
  readonly mount: MountTrace
  readonly sessionState: SessionMountState
}

function availableIds(resolved: readonly ResolvedCard[]): string[] {
  return resolved.filter(entry => entry.status.kind === 'ready').map(entry => entry.card.id)
}

function mountOf(card: CapabilityCard): Mount {
  return {
    ...card.mount.stateId === undefined ? {} : { stateId: card.mount.stateId },
    ...card.mount.adapterId === undefined ? {} : { adapterId: card.mount.adapterId },
    ...card.mount.adapterScale === undefined ? {} : { adapterScale: card.mount.adapterScale },
    ...card.mount.adapterVersion === undefined ? {} : { adapterVersion: card.mount.adapterVersion },
  }
}

/** Forces one mount onto every generation made through `inner`. */
export function withMount(inner: Generator, mount: Mount): Generator {
  return {
    generate: (request, onDelta) => inner.generate({ ...request, mount }, onDelta),
  }
}

function isEmptyMount(mount: Mount): boolean {
  return Object.keys(mount).length === 0
}

export async function mountedStep(input: MountedStepInput): Promise<MountedStepResult> {
  const policy = input.policy ?? DEFAULT_ROUTE_POLICY
  const resolved = resolveCatalog(input.cards, input.inventory)
  const available = availableIds(resolved)
  const mountedCard = input.sessionState.cardId === undefined
    ? undefined
    : input.cards.find(card => card.id === input.sessionState.cardId)

  const explicit = input.directive
  const directiveCard = explicit?.cardId === undefined
    ? undefined
    : input.cards.find(card => card.id.toLowerCase() === explicit.cardId!.toLowerCase())
  const forcedStateId = explicit?.stateId !== undefined
    ? (explicit.stateId === '' ? undefined : explicit.stateId)
    : directiveCard?.mount.stateId
  const forcedAdapterId = explicit?.adapterId !== undefined
    ? (explicit.adapterId === '' ? undefined : explicit.adapterId)
    : directiveCard?.mount.adapterId
  const forcedAdapterScale = forcedAdapterId === undefined
    ? undefined
    : (explicit?.adapterScale ?? directiveCard?.mount.adapterScale)
  const forced: Mount | undefined = explicit === undefined || (explicit.none !== true && directiveCard === undefined
    && explicit.stateId === undefined && explicit.adapterId === undefined && explicit.adapterScale === undefined)
    ? undefined
    : explicit.none
      ? {}
      : {
        ...forcedStateId === undefined ? {} : { stateId: forcedStateId },
        ...forcedAdapterId === undefined ? {} : { adapterId: forcedAdapterId },
        ...forcedAdapterScale === undefined ? {} : { adapterScale: forcedAdapterScale },
      }

  const dispatch = forced !== undefined
    ? { trigger: 'directive' as const, route: false }
    : dispatchRoute({
      state: input.sessionState,
      policy,
      text: input.task,
      available,
      ...mountedCard === undefined ? {} : { mountedCard },
    })

  let decision: RouteDecision | undefined
  if (dispatch.route) {
    const routeHooks: StepHooks | undefined = input.onRouteTrace === undefined
      ? undefined
      : { trace: input.onRouteTrace }
    decision = await routeOrDecline({
      task: input.task,
      resolved,
      // Explicitly pass `{}` when routerMount is empty so a model's static
      // stateId/adapterId never leaks into routing.
      generator: withMount(
        input.generator,
        input.routerMount === undefined || isEmptyMount(input.routerMount) ? {} : input.routerMount,
      ),
      config: { ...input.config, thinking: 'off' },
      ...routeHooks === undefined ? {} : { hooks: routeHooks },
      ...input.signal === undefined ? {} : { signal: input.signal },
      ...input.sessionId === undefined ? {} : { sessionId: `route:${input.sessionId}` },
      ...input.cwd === undefined ? {} : { cwd: input.cwd },
    })
  }

  const sessionState = decision !== undefined
    ? applyRouteResult(input.sessionState, { card: decision.card, via: decision.via, routedOn: input.task })
    : forced !== undefined
      ? input.sessionState
      : recordKeptMessage(input.sessionState)

  const effectiveCard = forced !== undefined ? directiveCard : decision === undefined ? mountedCard : decision.card
  const mount: Mount = forced !== undefined ? forced : effectiveCard === undefined ? {} : mountOf(effectiveCard)
  const mountTrace: MountTrace = {
    cardId: effectiveCard?.id ?? '',
    trigger: dispatch.trigger,
    reason: forced !== undefined
      ? (explicit?.none === true ? '用户要求不挂载（@unmount）' : '用户直接指定（指令）')
      : decision?.reason ?? 'kept the mounted capability',
    via: forced !== undefined ? (explicit?.none === true ? 'exit' : 'model') : decision?.via ?? 'exit',
    ...mount.stateId === undefined ? {} : { stateId: mount.stateId },
    ...mount.adapterId === undefined ? {} : { adapterId: mount.adapterId },
    ...mount.adapterScale === undefined ? {} : { adapterScale: mount.adapterScale },
    repairs: decision?.repairs ?? [],
    generations: decision?.generations ?? 0,
    promptTokens: decision?.promptTokens ?? 0,
    completionTokens: decision?.completionTokens ?? 0,
  }

  input.onMountDecided?.(mountTrace)
  const generator = withMount(input.generator, mount)

  const step = await decideStep({
    history: input.history,
    tools: input.tools,
    config: input.config,
    generator,
    ...input.hooks === undefined ? {} : { hooks: input.hooks },
    ...input.relay === undefined ? {} : { relay: input.relay },
    ...input.signal === undefined ? {} : { signal: input.signal },
    ...input.sessionId === undefined ? {} : { sessionId: input.sessionId },
    ...input.cwd === undefined ? {} : { cwd: input.cwd },
    ...effectiveCard?.system !== undefined
      ? { rawSystem: effectiveCard.system }
      : input.systemHead === undefined ? {} : { systemHead: input.systemHead },
  })

  return {
    ...step,
    mount: mountTrace,
    sessionState,
  }
}
