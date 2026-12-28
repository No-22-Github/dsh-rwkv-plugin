import type { StepHooks } from '../core/agent.ts'
import type { EditMode } from '../core/defaults.ts'
import type { DuplicateGateMode } from '../core/step-gates.ts'
import { EditMissGuard } from './edit-miss-guard.ts'
import { setFoldedUnreadPaths } from './folded-read-guard.ts'
import { SyntaxCycle } from './syntax-cycle.ts'

export interface EditGuardSettings {
  readonly missGuard?: EditMissGuard
  readonly syntaxCycle?: SyntaxCycle
}

interface GuardConfig {
  readonly guards: () => boolean
  readonly outputRepairs: () => boolean
  readonly editMode: () => EditMode
  readonly duplicateGateMode: () => DuplicateGateMode
  readonly editMissGuard: () => boolean
  readonly syntaxCycleHint: () => boolean
}

/** One cache pair per plugin instance. Re-evaluate volatile switches at use time. */
export function createEditGuards(reader: () => unknown, config: GuardConfig) {
  const misses = new EditMissGuard(reader)
  const cycles = new SyntaxCycle(reader)
  function active(): EditGuardSettings {
    if (!config.guards() || !config.outputRepairs() || config.editMode() !== 'tolerant') return {}
    const mode = config.duplicateGateMode()
    return {
      missGuard: mode !== 'off' && config.editMissGuard() ? misses : undefined,
      syntaxCycle: mode === 'bounded' && config.syntaxCycleHint() ? cycles : undefined,
    }
  }
  return {
    active,
    host: {
      guards: config.guards,
      editMode: config.editMode,
      outputRepairs: config.outputRepairs,
      missGuard: () => active().missGuard,
      syntaxCycle: () => active().syntaxCycle,
    },
    clear(session: string) {
      misses.clear(session)
      cycles.clear(session)
      setFoldedUnreadPaths(session, [])
    },
  }
}

export function editGuardHooks({ missGuard, syntaxCycle }: EditGuardSettings,
  session: string | undefined, cwd?: string, signal?: AbortSignal): StepHooks {
  if (!session) return {}
  return {
    ...syntaxCycle ? { unchangedSyntaxCycle: history => syntaxCycle.unchanged(session, history, cwd, signal) } : {},
    ...missGuard ? { unchangedEditMiss: args => missGuard.unchanged(session, args, cwd, signal) } : {},
  }
}
