// Shared session context assembly used by both the student adapter (`src/adapter.ts`)
// and the teacher distillation overlay (`rwkv-agent-pipeline/plugins/teacher.ts`),
// guaranteeing identical tool exclusion rules, history-mode options, and prompt
// overhead accounting across student and teacher runs.
//
// Zero `@deepseek-ai/*` runtime imports so container collection can load it
// directly from `/opt/dsh-rwkv-plugin/src`.

import {
  DEFAULT_AUTOFOLD_BACKBONE_MAX_TOKENS,
  DEFAULT_AUTOFOLD_HARD_SLACK_TOKENS,
  DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS,
  DEFAULT_WORKLIST_BUDGET_TOKENS,
  DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS,
  DEFAULT_WORKLIST_EXEMPT_RESULT_TOKENS,
  type HistoryMode,
} from './core/defaults.ts'
import { POST_TOOL_REMINDER_THINK } from './core/policy.ts'
import { cleanChatText, systemPrompt } from './core/prompt.ts'
import type { WireTool } from './core/tools.ts'
import type { WorklistOptions } from './core/worklist.ts'
import { countTokens } from './tokenizer.ts'

export { buildExcludedTools } from './core/tools.ts'

export interface HistoryModeConfigInput {
  readonly historyMode?: HistoryMode
  readonly worklistBudgetTokens?: number
  readonly worklistKeepRecentPairs?: number
  readonly worklistEpochTargetTokens?: number
  readonly worklistPinUneditedRead?: boolean
  readonly worklistBackboneMaxTokens?: number
  readonly worklistExemptResultTokens?: number
  readonly worklistHardCapTokens?: number
}

export function resolveHistoryModeConfig(input: HistoryModeConfigInput): {
  readonly worklist?: WorklistOptions
} {
  if (input.historyMode === 'auto-fold') {
    const budgetTokens = input.worklistBudgetTokens ?? DEFAULT_WORKLIST_BUDGET_TOKENS
    const epochTargetTokens = input.worklistEpochTargetTokens ?? DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS
    const hardCapTokens = input.worklistHardCapTokens !== undefined && input.worklistHardCapTokens > 0
      ? input.worklistHardCapTokens
      : budgetTokens + DEFAULT_AUTOFOLD_HARD_SLACK_TOKENS
    return {
      worklist: {
        backboneMaxTokens: input.worklistBackboneMaxTokens ?? DEFAULT_AUTOFOLD_BACKBONE_MAX_TOKENS,
        budgetTokens,
        epochTargetTokens,
        keepRecentPairs: input.worklistKeepRecentPairs ?? DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS,
        exemptResultTokens: input.worklistExemptResultTokens ?? DEFAULT_WORKLIST_EXEMPT_RESULT_TOKENS,
        hardCapTokens,
        ...(input.worklistPinUneditedRead ? { pinUneditedRead: true } : {}),
      },
    }
  }
  return {}
}

const TRAILING_DATE_LINE_RE = /\n(?:Current date: \d{4}-\d{2}-\d{2} \(.+\)\.)$/

/**
 * Build the teacher-facing system string and exact RWKV token overhead for
 * `auto-fold` mode so teacher folding cuts at the exact same
 * step boundaries the student plugin sees.
 */
export function prepareTeacherWorklistPrompts(options: {
  readonly catalog: readonly WireTool[]
  readonly filteredHead: string
  readonly dateLine?: string
  readonly guidance?: string
}): {
  readonly teacherSystem: string
  readonly rwkvSystemTokens: number
  readonly reminderTokens: number
} {
  const cleanHead = options.filteredHead.replace(TRAILING_DATE_LINE_RE, '')
  const head = `${cleanHead}${options.dateLine ? `\n\n${options.dateLine}` : ''}`
  const teacherSystem = options.guidance ? `${head}\n\n${options.guidance}` : head
  const rwkvSystem = systemPrompt(options.catalog, 'full', undefined, cleanHead, options.dateLine)
  return {
    teacherSystem,
    rwkvSystemTokens: countTokens(rwkvSystem),
    reminderTokens: countTokens(`User: ${cleanChatText(POST_TOOL_REMINDER_THINK)}\n\n`),
  }
}
