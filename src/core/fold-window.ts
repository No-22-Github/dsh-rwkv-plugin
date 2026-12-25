import { countTokens } from '../tokenizer.ts'
import {
  extractSpillLocator,
  findLatestUneditedReadPair,
  formatStageArchiveNote,
  historyItemPromptBytes,
  maskResultInPlace,
  pairTargetPath,
  READ_PIN_TOOLS,
  WRITE_PIN_TOOLS,
  type CallPair,
} from './fold-pairs.ts'
import type { HistoryItem } from './policy.ts'
import { formatHistoryThink } from './prompt.ts'

const HARD_CAP_REASONING_MAX_TOKENS = 64

export interface ContextFoldEvent {
  readonly kind: 'in-place' | 'stage-archive' | 'prior-turn'
  readonly beforeTokens: number
  readonly afterTokens: number
  readonly foldedTools: number
}

export interface ActiveWindowResult {
  readonly items: HistoryItem[]
  readonly duplicateFrom: number
  readonly totalTokens: number
  readonly maskedCallIds?: ReadonlySet<string>
  readonly foldEvent?: ContextFoldEvent
}
const EDIT_OBS_TOOLS: ReadonlySet<string> = new Set(['edit', 'edit_file'])
const WRITE_FULL_TOOLS: ReadonlySet<string> = new Set(['write', 'write_file'])

function isFullFileReadCall(callItem: HistoryItem | undefined, resultItem: HistoryItem | undefined): boolean {
  if (callItem?.kind !== 'call') return false
  const { args } = callItem
  if (
    args.offset != null
    || args.limit != null
    || args.start_line != null
    || args.end_line != null
  ) {
    return false
  }
  if (resultItem?.kind === 'result') {
    if (extractSpillLocator(resultItem.text) !== undefined) return false
    if (/Showing lines \d+-\d+ of \d+/i.test(resultItem.text)) return false
  }
  return true
}

function samePairTarget(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && a === b
}

export interface InPlaceWindowOptions {
  readonly baseOverhead: number
  readonly budgetTokens: number
  readonly epochTargetTokens: number
  readonly hardCap: number
  readonly keepRecentCount: number
  readonly exemptResultTokens: number
  readonly emptyThink: boolean
  readonly historyThinkMaxTokens?: number
  readonly omitEmptyHistoryThink?: boolean
  readonly pinUneditedRead?: boolean
  readonly cwd?: string
  readonly fullTok: readonly number[]
  readonly bareTok: readonly number[]
  readonly rawResultTok?: readonly number[]
  readonly reminderTokOfResult: (resultItem: Extract<HistoryItem, { kind: 'result' }>) => number
}

/**
 * Module 2 (`auto-fold v2`): causal batch in-place observation masking (`budgetTokens -> epochTargetTokens`)
 * with `< exemptResultTokens` exemption, `keepRecentCount` floor, and git-free Stage Archive at `hardCap`.
 */
export function buildInPlaceFoldWindow(
  history: readonly HistoryItem[],
  turnStart: number,
  pairs: readonly CallPair[],
  opts: InPlaceWindowOptions,
): ActiveWindowResult {
  const targetLow = opts.epochTargetTokens > 0 && opts.epochTargetTokens < opts.budgetTokens
    ? opts.epochTargetTokens
    : opts.budgetTokens
  const keepFloor = Math.max(0, opts.keepRecentCount)

  const maskedByResultIdx = new Map<number, { item: Extract<HistoryItem, { kind: 'result' }>; tok: number }>()
  const pairByResultIdx = new Map<number, CallPair>()
  const pairTargets = pairs.map(pair => pairTargetPath(pair, history, opts.cwd))
  const pairIsFullRead = pairs.map(pair =>
    pair.ok && READ_PIN_TOOLS.has(pair.name) && isFullFileReadCall(history[pair.callIndex], history[pair.resultIndex]),
  )
  for (const pair of pairs) pairByResultIdx.set(pair.resultIndex, pair)

  /**
   * True when `pairsSub[pIdx]` is provably superseded without losing the only
   * full-file view of its target (so masking it never triggers an unnecessary
   * `foldedUnreadPaths` re-read):
   *   1. Failed file call (`!pair.ok`) later resolved by a succeeding read/write on the same file;
   *   2. Intermediate `edit` / `edit_file` output superseded by a later succeeding
   *      write or full read on the same file;
   *   3. Earlier `read` / `read_file` completely superseded by a later `write` / `write_file`
   *      or by an unmasked full `read` kept in `[maskLimit .. pairsSub.length)`.
   */
  const isRedundantSameFileSnapshot = (
    pIdx: number,
    pairsSub: readonly CallPair[],
    maskLimit: number,
  ): boolean => {
    const pair = pairsSub[pIdx]!
    const target = pairTargets[pIdx]
    if (target === undefined) return false
    if (!pair.ok) {
      if (!EDIT_OBS_TOOLS.has(pair.name) && !READ_PIN_TOOLS.has(pair.name) && !WRITE_FULL_TOOLS.has(pair.name)) {
        return false
      }
      for (let laterIdx = pIdx + 1; laterIdx < pairsSub.length; laterIdx++) {
        const later = pairsSub[laterIdx]!
        if (
          later.ok
          && samePairTarget(target, pairTargets[laterIdx])
          && (WRITE_PIN_TOOLS.has(later.name) || READ_PIN_TOOLS.has(later.name))
        ) {
          return true
        }
      }
      return false
    }
    if (EDIT_OBS_TOOLS.has(pair.name)) {
      for (let laterIdx = pIdx + 1; laterIdx < pairsSub.length; laterIdx++) {
        const later = pairsSub[laterIdx]!
        if (
          later.ok
          && samePairTarget(target, pairTargets[laterIdx])
          && (WRITE_PIN_TOOLS.has(later.name) || pairIsFullRead[laterIdx])
        ) {
          return true
        }
      }
      return false
    }
    if (READ_PIN_TOOLS.has(pair.name)) {
      for (let laterIdx = pIdx + 1; laterIdx < pairsSub.length; laterIdx++) {
        const later = pairsSub[laterIdx]!
        if (!later.ok || !samePairTarget(target, pairTargets[laterIdx])) continue
        if (
          WRITE_FULL_TOOLS.has(later.name)
          || (laterIdx >= maskLimit && !maskedCallIndices.has(later.callIndex) && pairIsFullRead[laterIdx])
        ) {
          return true
        }
      }
    }
    return false
  }

  // Raw token counts only affect masking. Most turns never reach that budget.
  const rawCounts: number[] = []
  const rawTokens = (index: number) => {
    const item = history[index] as Extract<HistoryItem, { kind: 'result' }>
    return opts.rawResultTok?.[index] ?? (rawCounts[index] ??= countTokens(item.text))
  }

  const getMasked = (pair: CallPair): { item: Extract<HistoryItem, { kind: 'result' }>; tok: number } => {
    let entry = maskedByResultIdx.get(pair.resultIndex)
    if (entry !== undefined) return entry
    const callItem = history[pair.callIndex] as Extract<HistoryItem, { kind: 'call' }>
    const resultItem = history[pair.resultIndex] as Extract<HistoryItem, { kind: 'result' }>
    const maskedItem = maskResultInPlace(callItem, resultItem, rawTokens(pair.resultIndex))
    const tok = countTokens(historyItemPromptBytes(maskedItem, opts.emptyThink)) + opts.reminderTokOfResult(maskedItem)
    entry = { item: maskedItem, tok }
    maskedByResultIdx.set(pair.resultIndex, entry)
    return entry
  }

  let archivedCount = 0
  const maskedCallIndices = new Set<number>()
  const clearedReasoning = new Set<number>()
  const tightenedReasoning = new Map<number, { readonly text: string; readonly tok: number }>()
  const tightenCap = opts.historyThinkMaxTokens !== undefined && opts.historyThinkMaxTokens > 0
    ? Math.min(HARD_CAP_REASONING_MAX_TOKENS, opts.historyThinkMaxTokens)
    : HARD_CAP_REASONING_MAX_TOKENS
  let lastStepFold: ContextFoldEvent | undefined

  const assembleInPlace = (endIndex: number, pairsSub: readonly CallPair[]): { items: HistoryItem[]; tokens: number } => {
    const archivedPairs = archivedCount > 0 ? pairsSub.slice(0, archivedCount) : []
    const archivedIdxSet = new Set<number>()
    for (const ap of archivedPairs) {
      archivedIdxSet.add(ap.callIndex)
      archivedIdxSet.add(ap.resultIndex)
    }
    const archiveText = archivedPairs.length > 0 ? formatStageArchiveNote(archivedPairs, history, opts.cwd) : undefined
    const archiveTok = archiveText !== undefined ? countTokens(`User: ${archiveText}\n\n`) : 0
    const items: HistoryItem[] = []
    let tokens = opts.baseOverhead
    let archiveInserted = false

    for (let idx = turnStart; idx < endIndex; idx++) {
      if (archivedIdxSet.has(idx)) continue
      const raw = history[idx]!
      if (!archiveInserted && archiveText !== undefined && (raw.kind === 'call' || raw.kind === 'assistant')) {
        items.push({ kind: 'note', text: archiveText })
        tokens += archiveTok
        archiveInserted = true
      }
      const pair = raw.kind === 'result' ? pairByResultIdx.get(idx) : undefined
      if (pair !== undefined && maskedCallIndices.has(pair.callIndex)) {
        const m = getMasked(pair)
        items.push(m.item)
        tokens += m.tok
      } else if ((raw.kind === 'call' || raw.kind === 'assistant') && raw.reasoning && clearedReasoning.has(idx)) {
        items.push({ ...raw, reasoning: undefined })
        tokens += opts.bareTok[idx]!
      } else if ((raw.kind === 'call' || raw.kind === 'assistant') && raw.reasoning && tightenedReasoning.has(idx)) {
        const tight = tightenedReasoning.get(idx)!
        items.push({ ...raw, reasoning: tight.text })
        tokens += tight.tok
      } else {
        items.push(raw)
        tokens += opts.fullTok[idx]!
      }
    }
    if (!archiveInserted && archiveText !== undefined) {
      items.push({ kind: 'note', text: archiveText })
      tokens += archiveTok
    }
    return { items, tokens }
  }

  for (let k = 0; k < pairs.length; k++) {
    const isLast = k === pairs.length - 1
    const pairsSub = pairs.slice(0, k + 1)
    const endAtK = isLast ? history.length : pairs[k]!.resultIndex + 1
    let cur = assembleInPlace(endAtK, pairsSub)
    const beforeTokens = cur.tokens
    const maskedBefore = maskedCallIndices.size
    const archivedBefore = archivedCount
    const tryMaskPair = (pair: CallPair, bypassExempt: boolean): boolean => {
      if (maskedCallIndices.has(pair.callIndex)) return false
      if (!bypassExempt && rawTokens(pair.resultIndex) < opts.exemptResultTokens) return false
      const maskedTok = getMasked(pair).tok
      const saved = opts.fullTok[pair.resultIndex]! - maskedTok
      if (saved <= 0) return false
      maskedCallIndices.add(pair.callIndex)
      cur.tokens -= saved
      return true
    }

    if (cur.tokens > opts.budgetTokens) {
      const maskLimit = Math.max(archivedCount, pairsSub.length - keepFloor)
      const pinnedRead = opts.pinUneditedRead && keepFloor >= 1 && maskLimit > archivedCount
        ? findLatestUneditedReadPair(
            pairsSub.slice(archivedCount, maskLimit),
            history,
            pair => opts.bareTok[pair.callIndex]! + opts.bareTok[pair.resultIndex]!,
            opts.cwd,
            pairsSub.slice(maskLimit).filter(p => !maskedCallIndices.has(p.callIndex)),
          )
        : undefined
      let changed = false
      // Pass 1: chronological oldest-first masking down to `targetLow`, skipping `pinnedRead`
      // and unsuperseded `< exemptResultTokens` results.
      for (let pIdx = archivedCount; pIdx < maskLimit; pIdx++) {
        if (cur.tokens <= targetLow) break
        const pair = pairsSub[pIdx]!
        if (pinnedRead !== undefined && pair === pinnedRead) continue
        const redundant = isRedundantSameFileSnapshot(pIdx, pairsSub, maskLimit)
        if (tryMaskPair(pair, redundant)) changed = true
      }
      // Pass 2: within the same batch fold (zero extra prefix-cache breaks), sweep any
      // remaining redundant same-file snapshots (superseded edit windows, resolved file
      // errors, or reads duplicated by a kept full read/write) to prevent multi-version
      // WKV state superposition across the next epochTarget -> budgetTokens append-only epoch.
      for (let pIdx = archivedCount; pIdx < maskLimit; pIdx++) {
        const pair = pairsSub[pIdx]!
        if (pinnedRead !== undefined && pair === pinnedRead) continue
        if (!isRedundantSameFileSnapshot(pIdx, pairsSub, maskLimit)) continue
        if (tryMaskPair(pair, true)) changed = true
      }
      if (pinnedRead !== undefined && cur.tokens > opts.budgetTokens) {
        if (tryMaskPair(pinnedRead, false)) changed = true
      }
      if (changed) cur = assembleInPlace(endAtK, pairsSub)
    }
    if (!opts.emptyThink && cur.tokens > opts.hardCap) {
      // Pass 1 under hardCap: compact overlong past reasoning to <=64 tokens
      // (preserving real head+tail reasoning, never fabricating empty `<think></think>` shells).
      let tightChanged = false
      for (let idx = turnStart; idx < endAtK; idx++) {
        if (cur.tokens <= opts.hardCap) break
        const item = history[idx]!
        if ((item.kind === 'call' || item.kind === 'assistant') && item.reasoning && !tightenedReasoning.has(idx) && !clearedReasoning.has(idx)) {
          const compact = formatHistoryThink(item.reasoning, tightenCap)
          const compactTok = countTokens(historyItemPromptBytes(
            { ...item, reasoning: compact },
            false,
            opts.historyThinkMaxTokens,
            opts.omitEmptyHistoryThink === true,
          ))
          if (compactTok < opts.fullTok[idx]!) {
            tightenedReasoning.set(idx, { text: compact, tok: compactTok })
            cur.tokens -= opts.fullTok[idx]! - compactTok
            tightChanged = true
          }
        }
      }
      if (tightChanged) cur = assembleInPlace(endAtK, pairsSub)
    }
    if (cur.tokens > opts.hardCap) {
      // Before destructive Stage Archive deletes tool calls, mask >= exemptResultTokens
      // results in older recent pairs while preserving the very latest pair verbatim.
      const recentStart = Math.max(archivedCount, pairsSub.length - keepFloor)
      const recentLimit = Math.max(archivedCount, pairsSub.length - 1)
      let recentChanged = false
      for (let pIdx = recentStart; pIdx < recentLimit; pIdx++) {
        if (cur.tokens <= opts.hardCap) break
        if (tryMaskPair(pairsSub[pIdx]!, false)) recentChanged = true
      }
      if (recentChanged) cur = assembleInPlace(endAtK, pairsSub)
    }
    while (cur.tokens > opts.hardCap && (pairsSub.length - archivedCount) > 1) {
      const droppedPair = pairsSub[archivedCount]!
      archivedCount++
      maskedCallIndices.delete(droppedPair.callIndex)
      cur = assembleInPlace(endAtK, pairsSub)
    }
    if (!opts.emptyThink && opts.omitEmptyHistoryThink === true && cur.tokens > opts.hardCap) {
      // Last-resort hardCap relief when omitting empty think tags is enabled:
      // drop reasoning cleanly without emitting `<think></think>`.
      let clearedChanged = false
      for (let idx = turnStart; idx < endAtK; idx++) {
        if (cur.tokens <= opts.hardCap) break
        const item = history[idx]!
        if ((item.kind === 'call' || item.kind === 'assistant') && item.reasoning && !clearedReasoning.has(idx)) {
          clearedReasoning.add(idx)
          tightenedReasoning.delete(idx)
          clearedChanged = true
          cur = assembleInPlace(endAtK, pairsSub)
        }
      }
      if (clearedChanged) cur = assembleInPlace(endAtK, pairsSub)
    }
    if (isLast) {
      const deltaArchived = archivedCount - archivedBefore
      const deltaMasked = Math.max(0, maskedCallIndices.size - (maskedBefore - deltaArchived))
      const foldedTools = deltaArchived + deltaMasked
      if (foldedTools > 0 || cur.tokens < beforeTokens) {
        lastStepFold = {
          kind: deltaArchived > 0 ? 'stage-archive' : 'in-place',
          beforeTokens,
          afterTokens: cur.tokens,
          foldedTools,
        }
      }
    }
  }

  const finalBuilt = assembleInPlace(history.length, pairs)
  const duplicateFrom = archivedCount > 0 ? pairs[archivedCount - 1]!.resultIndex + 1 : turnStart
  const maskedCallIds = new Set<string>()
  for (const callIdx of maskedCallIndices) {
    const callItem = history[callIdx]
    if (callItem?.kind === 'call') maskedCallIds.add(callItem.id)
  }

  return {
    items: finalBuilt.items,
    duplicateFrom,
    totalTokens: finalBuilt.tokens,
    ...(maskedCallIds.size > 0 ? { maskedCallIds } : {}),
    ...(lastStepFold !== undefined ? { foldEvent: lastStepFold } : {}),
  }
}
