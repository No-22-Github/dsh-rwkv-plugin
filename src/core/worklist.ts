import { countTokens } from '../tokenizer.ts'
import {
  DEFAULT_AUTOFOLD_BACKBONE_MAX_TOKENS,
  DEFAULT_AUTOFOLD_HARD_SLACK_TOKENS,
  DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS,
  DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS,
  DEFAULT_WORKLIST_EXEMPT_RESULT_TOKENS,
} from './defaults.ts'
import {
  collectPairs, foldCompletedTurnCompact, foldedUnreadPaths, historyItemPromptBytes,
  isRuntimeContextNote, itemsTokens,
} from './fold-pairs.ts'
import { buildInPlaceFoldWindow, type ContextFoldEvent } from './fold-window.ts'
import {
  DEFAULT_POST_TOOL_REMINDER_MODE, toolFailureReminder, transcriptEntries,
  type HistoryItem, type PostToolReminderMode, type TranscriptOptions,
} from './policy.ts'
import { cleanChatText, formatHistoryThink, type Entry } from './prompt.ts'
import type { WireTool } from './tools.ts'

export type { ContextFoldEvent }
export { foldedUnreadPaths }
export {
  DEFAULT_AUTOFOLD_BACKBONE_MAX_TOKENS,
  DEFAULT_AUTOFOLD_HARD_CAP_TOKENS,
  DEFAULT_AUTOFOLD_HARD_SLACK_TOKENS,
  DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS,
  DEFAULT_WORKLIST_BUDGET_TOKENS,
  DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS,
  DEFAULT_WORKLIST_EXEMPT_RESULT_TOKENS,
  FOLDED_OUTPUT_MARKER,
} from './defaults.ts'

export interface WorklistOptions {
  readonly budgetTokens: number
  readonly hardCapTokens?: number
  readonly backboneMaxTokens?: number
  readonly keepRecentPairs?: number
  readonly epochTargetTokens?: number
  readonly pinUneditedRead?: boolean
  readonly exemptResultTokens?: number
}

export interface FoldWorklistInput extends WorklistOptions {
  readonly systemTokens: number
  /** Extra per-step reminder tokens rendered after each result in active turn (`User: ${POST_TOOL_REMINDER_THINK}\n\n`). */
  readonly reminderTokens?: number
  /** Per-step post-tool reminder mode for accurate token accounting of ok vs failed results. */
  readonly postToolReminderMode?: PostToolReminderMode
  /** Tool catalog used to compute exact failure-reminder token overhead when a result failed. */
  readonly tools?: readonly WireTool[]
  /** False (default): include past step reasoning in token count; true: empty `<think></think>`. */
  readonly historyEmptyThink?: boolean
  /** Preserve final assistant reasoning on completed prior turns across fold boundaries. */
  readonly keepCompletedTurnReasoning?: boolean
  /** Optional deterministic RWKV token cap for past-step reasoning when `historyEmptyThink === false`. */
  readonly historyThinkMaxTokens?: number
  /** Omit synthetic empty `<think></think>` shells on empty-reasoning history items (matches `thinking: 'auto'`). */
  readonly omitEmptyHistoryThink?: boolean
  /** Session working directory for normalizing relative vs absolute paths in `foldedUnread` & notes. */
  readonly cwd?: string
}

export interface WorklistFoldResult {
  readonly items: HistoryItem[]
  readonly duplicateFrom: number
  readonly promptTokens: number
  readonly foldedUnread: readonly string[]
  readonly maskedCallIds?: ReadonlySet<string>
  readonly foldEvent?: ContextFoldEvent
}

export interface WorklistEntryOptions extends TranscriptOptions,
  Omit<FoldWorklistInput, 'tools' | 'postToolReminderMode' | 'reminderTokens'> {}

function truncateTextToBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 8) return '...'
  let lo = 0
  let hi = text.length
  const suffix = ' ...(truncated)'
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = `${text.slice(0, mid).trimEnd()}${suffix}`
    if (countTokens(`User: ${candidate}\n\n`) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return lo > 0 ? `${text.slice(0, lo).trimEnd()}${suffix}` : '...'
}

const PASS1_REASONING_MAX_TOKENS = 64

interface HistoryThinkOpts {
  readonly emptyThink: boolean
  readonly maxTokens?: number
  readonly keepReasoning: boolean
  readonly omitEmptyHistoryThink: boolean
}

interface PriorFoldOpts extends HistoryThinkOpts {
  readonly backboneMax: number
  readonly cwd?: string
}

function foldPriorTurnsCompact(
  history: readonly HistoryItem[],
  userStarts: readonly number[],
  opts: PriorFoldOpts,
): { priorItems: HistoryItem[]; priorTokens: number } {
  if (userStarts.length <= 1) return { priorItems: [], priorTokens: 0 }
  const countItems = (items: readonly HistoryItem[]) =>
    itemsTokens(items, opts.emptyThink, opts.maxTokens, opts.omitEmptyHistoryThink)
  const keepOpt = opts.keepReasoning ? { keepReasoning: true } : undefined

  const priorTurns: HistoryItem[][] = []
  for (let t = 0; t < userStarts.length - 1; t++) {
    const from = t === 0 ? 0 : userStarts[t]!
    const to = userStarts[t + 1]!
    priorTurns.push(foldCompletedTurnCompact(history, from, to, opts.cwd, keepOpt))
  }

  let priorTokens = priorTurns.reduce((sum, turn) => sum + countItems(turn), 0)
  const pass1ReasoningCap = opts.maxTokens !== undefined && opts.maxTokens > 0
    ? Math.min(PASS1_REASONING_MAX_TOKENS, opts.maxTokens)
    : PASS1_REASONING_MAX_TOKENS
  const pass1ReplyMaxTokens = opts.maxTokens !== undefined && opts.maxTokens > 0 ? opts.maxTokens : undefined

  // Pass 1: truncate older prior turns' assistant replies (and preserved reasoning via 60/40 token cap) first.
  for (let t = 0; t < priorTurns.length && priorTokens > opts.backboneMax; t++) {
    const turn = priorTurns[t]!
    let changed = false
    const nextTurn = turn.map(item => {
      if (item.kind !== 'assistant') return item
      const trimTextByChars = item.text.length > 200
      const trimTextByTokens = pass1ReplyMaxTokens !== undefined && countTokens(item.text) > pass1ReplyMaxTokens
      const trimText = trimTextByChars || trimTextByTokens
      const renderedReasoning = !opts.emptyThink && item.reasoning !== undefined
        ? formatHistoryThink(item.reasoning, opts.maxTokens)
        : undefined
      const trimReasoning = renderedReasoning !== undefined && countTokens(renderedReasoning) > pass1ReasoningCap
      if (!trimText && !trimReasoning) return item
      changed = true
      const nextText = !trimText
        ? item.text
        : trimTextByTokens && !trimTextByChars
          ? truncateTextToBudget(item.text, pass1ReplyMaxTokens!)
          : `${Array.from(item.text).slice(0, 180).join('').trimEnd()} ...(truncated)`
      return {
        ...item,
        ...(trimText ? { text: nextText } : {}),
        ...(trimReasoning ? { reasoning: formatHistoryThink(item.reasoning!, pass1ReasoningCap) } : {}),
      }
    })
    if (changed) {
      priorTokens += countItems(nextTurn) - countItems(turn)
      priorTurns[t] = nextTurn
    }
  }

  // Pass 2: drop oldest non-Turn-1 prior turns while preserving Turn 1 (`priorTurns[0]`).
  while (priorTurns.length > 1 && priorTokens > opts.backboneMax) {
    const [dropped] = priorTurns.splice(1, 1)
    if (dropped !== undefined) priorTokens -= countItems(dropped)
  }

  // Pass 3: if Turn 1 alone still exceeds backboneMax, strip its assistant reply and
  // cap its user text while ALWAYS preserving Turn 1's runtime-context note(s).
  if (priorTurns.length === 1 && priorTokens > opts.backboneMax) {
    const turn0 = priorTurns[0]!
    const runtimeNotes = turn0.filter(isRuntimeContextNote)
    let candidate: HistoryItem[] = turn0.filter(item => item.kind !== 'assistant')
    let candidateTok = countItems(candidate)
    if (candidateTok > opts.backboneMax) {
      const remainingForUser = Math.max(16, opts.backboneMax - countItems(runtimeNotes))
      const users = turn0.filter((item): item is Extract<HistoryItem, { kind: 'user' }> => item.kind === 'user')
      const perUserBudget = users.length > 0 ? Math.floor(remainingForUser / users.length) : remainingForUser
      candidate = turn0.flatMap<HistoryItem>(item => {
        if (isRuntimeContextNote(item)) return [item]
        if (item.kind === 'user') return [{ kind: 'user' as const, text: truncateTextToBudget(item.text, perUserBudget) }]
        return []
      })
      candidateTok = countItems(candidate)
    }
    priorTurns[0] = candidate
    priorTokens = candidateTok
  }

  return { priorItems: priorTurns.flat(), priorTokens }
}

export function foldWorklist(history: readonly HistoryItem[], input: FoldWorklistInput): WorklistFoldResult {
  const emptyThink = input.historyEmptyThink ?? false
  const keepCompletedTurnReasoning = input.keepCompletedTurnReasoning === true
  const omitEmptyHistoryThink = input.omitEmptyHistoryThink === true
  const historyThinkMaxTokens = input.historyThinkMaxTokens !== undefined && input.historyThinkMaxTokens > 0
    ? input.historyThinkMaxTokens
    : undefined
  if (history.length === 0) {
    return { items: [], duplicateFrom: 0, promptTokens: input.systemTokens, foldedUnread: [] }
  }

  const userStarts: number[] = []
  for (let i = 0; i < history.length; i++) {
    if (history[i]!.kind === 'user') userStarts.push(i)
  }
  if (userStarts.length === 0) {
    const tok = input.systemTokens + itemsTokens(history, emptyThink, historyThinkMaxTokens, omitEmptyHistoryThink)
    return { items: [...history], duplicateFrom: 0, promptTokens: tok, foldedUnread: [] }
  }

  const turnStart = userStarts.length === 1 ? 0 : userStarts[userStarts.length - 1]!
  const backboneMax = input.backboneMaxTokens ?? DEFAULT_AUTOFOLD_BACKBONE_MAX_TOKENS

  const reminderMode: PostToolReminderMode = input.postToolReminderMode ?? DEFAULT_POST_TOOL_REMINDER_MODE
  const baseReminderTok = reminderMode === 'current_turn' ? (input.reminderTokens ?? 0) : 0
  const includeFailureReminder = reminderMode === 'failure_only' || (reminderMode === 'current_turn' && baseReminderTok > 0)
  const framingTok = (input.reminderTokens ?? 0) > 0 || input.postToolReminderMode !== undefined
    ? countTokens(omitEmptyHistoryThink ? 'System: \n\nAssistant:' : 'System: \n\nAssistant: <think')
    : 0

  const { priorItems, priorTokens } = foldPriorTurnsCompact(history, userStarts, {
    emptyThink,
    keepReasoning: keepCompletedTurnReasoning,
    omitEmptyHistoryThink,
    ...(historyThinkMaxTokens === undefined ? {} : { maxTokens: historyThinkMaxTokens }),
    backboneMax,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
  })

  const pairs = collectPairs(history, turnStart, history.length)
  const baseOverhead = input.systemTokens + framingTok + priorTokens
  const hardCap = input.hardCapTokens !== undefined && input.hardCapTokens > 0
    ? input.hardCapTokens
    : input.budgetTokens + DEFAULT_AUTOFOLD_HARD_SLACK_TOKENS
  const keepRecentCount = Math.max(0, input.keepRecentPairs ?? DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS)
  const exemptResultTokens = Math.max(0, input.exemptResultTokens ?? DEFAULT_WORKLIST_EXEMPT_RESULT_TOKENS)

  const reminderTokOfResult = (res: Extract<HistoryItem, { kind: 'result' }>): number => {
    if (res.ok) return baseReminderTok
    if (!includeFailureReminder) return 0
    return countTokens(`User: ${cleanChatText(toolFailureReminder(res.name, res.text, false, input.tools ?? []))}\n\n`)
  }

  const fullTok = new Array<number>(history.length).fill(0)
  const bareTok = new Array<number>(history.length).fill(0)
  for (let i = turnStart; i < history.length; i++) {
    const item = history[i]!
    if (item.kind === 'result') {
      fullTok[i] = countTokens(historyItemPromptBytes(item, emptyThink, historyThinkMaxTokens, omitEmptyHistoryThink)) + reminderTokOfResult(item)
      bareTok[i] = fullTok[i]!
    } else {
      fullTok[i] = countTokens(historyItemPromptBytes(item, emptyThink, historyThinkMaxTokens, omitEmptyHistoryThink))
      bareTok[i] = (item.kind === 'call' || item.kind === 'assistant') && item.reasoning && !emptyThink
        ? countTokens(historyItemPromptBytes({ ...item, reasoning: undefined }, emptyThink, historyThinkMaxTokens, omitEmptyHistoryThink))
        : fullTok[i]!
    }
  }

  const epochTargetTokens = Math.max(
    0,
    input.epochTargetTokens ?? DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS,
  )

  const finalWin = buildInPlaceFoldWindow(history, turnStart, pairs, {
    baseOverhead, budgetTokens: input.budgetTokens, hardCap, keepRecentCount, emptyThink,
    pinUneditedRead: input.pinUneditedRead === true, cwd: input.cwd, fullTok, bareTok,
    epochTargetTokens, exemptResultTokens, historyThinkMaxTokens, omitEmptyHistoryThink, reminderTokOfResult,
  })
  const items = [...priorItems, ...finalWin.items]

  let foldEvent = finalWin.foldEvent
  if (foldEvent === undefined && pairs.length === 0 && userStarts.length > 1) {
    const prevFrom = userStarts.length === 2 ? 0 : userStarts[userStarts.length - 2]!
    const prevSlice = history.slice(prevFrom, turnStart)
    const prevToolCount = prevSlice.filter(item => item.kind === 'call').length
    if (prevToolCount > 0) {
      const rawPrevTok = itemsTokens(prevSlice, emptyThink, historyThinkMaxTokens, omitEmptyHistoryThink)
      const foldedPrevTok = itemsTokens(
        foldCompletedTurnCompact(history, prevFrom, turnStart, input.cwd, keepCompletedTurnReasoning ? { keepReasoning: true } : undefined),
        emptyThink,
        historyThinkMaxTokens,
        omitEmptyHistoryThink,
      )
      const saved = rawPrevTok - foldedPrevTok
      if (saved >= 100) {
        foldEvent = {
          kind: 'prior-turn',
          beforeTokens: finalWin.totalTokens + saved,
          afterTokens: finalWin.totalTokens,
          foldedTools: prevToolCount,
        }
      }
    }
  }

  return {
    items,
    duplicateFrom: finalWin.duplicateFrom,
    promptTokens: finalWin.totalTokens,
    ...(finalWin.maskedCallIds !== undefined ? { maskedCallIds: finalWin.maskedCallIds } : {}),
    ...(foldEvent !== undefined ? { foldEvent } : {}),
    foldedUnread: foldedUnreadPaths(history, items, input.cwd),
  }
}

export function worklistEntries(
  history: readonly HistoryItem[],
  options: WorklistEntryOptions,
): { entries: Entry[]; fold: WorklistFoldResult } {
  const effectiveMode: PostToolReminderMode | undefined = options.reminders === false
    ? 'none'
    : options.postToolReminderMode
  const reminderTokens = options.reminders === false || !options.postToolReminder || (effectiveMode ?? DEFAULT_POST_TOOL_REMINDER_MODE) !== 'current_turn'
    ? 0
    : countTokens(`User: ${cleanChatText(options.postToolReminder)}\n\n`)
  const fold = foldWorklist(history, {
    ...options,
    reminderTokens,
    postToolReminderMode: effectiveMode,
  })
  const entries = transcriptEntries(fold.items, options)
  return { entries, fold }
}
