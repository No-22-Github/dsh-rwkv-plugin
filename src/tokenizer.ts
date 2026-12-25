// Exact RWKV World token counts.
//
// One process-wide tokenizer over the vendored rwkv-tokenizer WASM (CJS glue,
// see vendor/rwkv-tokenizer/NOTICE.md). The vocabulary is the same one
// rwkv-tokenizer-go counts with, so budgets and every token number reported
// for training data / evaluations share one unit.
//
// The WASM is loaded lazily on the first count: 2.3 MB read plus instantiation,
// about 5 ms, once per process. Nothing here imports the DSH runtime, so the
// pipeline's teacher plugin can mount the same code.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

interface WorldTokenizer {
  encode(text: string): Uint16Array
  decode(ids: Uint16Array): string
  vocab_size(): number
}

let cached: WorldTokenizer | undefined

/**
 * The package root, one level above both `src/` (pipeline imports the source)
 * and `lib/index.js` (DSH loads the bundle), so `vendor/` resolves the same way
 * in both.
 */
function load(): WorldTokenizer {
  const require = createRequire(import.meta.url)
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const module = require(join(root, 'vendor/rwkv-tokenizer/rwkv_tokenizer.js')) as {
    WorldTokenizer: new () => WorldTokenizer
  }
  return new module.WorldTokenizer()
}

/** Exact RWKV World token ids for `text`. */
export function encodeTokens(text: string): Uint16Array {
  cached ??= load()
  return cached.encode(text)
}

/** Decode RWKV World token ids back to UTF-8 text. */
export function decodeTokens(ids: Uint16Array): string {
  cached ??= load()
  return cached.decode(ids)
}

/** Exact number of RWKV World tokens `text` encodes to. */
export function countTokens(text: string): number {
  return encodeTokens(text).length
}

/** Slice repeatedly by code point without rebuilding strings from arrays.
 * Only supplementary characters require a code point to UTF-16 index. */
export function codePointSlices(text: string) {
  let offsets: number[] | undefined
  if (/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text)) {
    offsets = [0]
    let at = 0
    for (const char of text) offsets.push(at += char.length)
  }
  const length = offsets ? offsets.length - 1 : text.length
  const piece = (n: number, tail: boolean) => {
    const index = tail ? length - n : n
    const at = offsets?.[index] ?? index
    return tail ? text.slice(at) : text.slice(0, at)
  }
  return { length, piece }
}

/**
 * Deterministically truncate `text` to at most `maxTokens` RWKV World tokens
 * keeping ~60% head and ~40% tail joined by `separator`.
 *
 * Cuts only on valid Unicode code-point boundaries snapped to exact RWKV World
 * token boundaries (verified against `encodeTokens(text)`) without ever calling
 * WASM `decode()`, avoiding Rust WASM panics on incomplete multi-byte UTF-8
 * slices, preserving literal U+FFFD inputs, and guaranteeing `countTokens(out) <= maxTokens`
 * with strict idempotence.
 */
export function truncateTokensHeadTail(text: string, maxTokens: number, separator = ' ... '): string {
  if (maxTokens <= 0) return text
  const fullIds = encodeTokens(text)
  if (fullIds.length <= maxTokens) return text

  // Keep exactly the original binary search probes: token merges can make
  // counts non-monotone. Both ends use code point lengths, not UTF-16 offsets.
  const { length, piece } = codePointSlices(text)
  const slice = (budget: number, tail = false): string => {
    if (budget <= 0) return ''
    let lo = 0
    let hi = length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (countTokens(piece(mid, tail)) <= budget) lo = mid
      else hi = mid - 1
    }
    // Snap to a span of whole tokens from the uncut input.
    for (let n = lo; n > 0 && lo - n <= 32; n--) {
      const candidate = piece(n, tail)
      const ids = encodeTokens(candidate)
      const offset = tail ? fullIds.length - ids.length : 0
      if (ids.length && ids.length <= fullIds.length && ids.every((id, i) => id === fullIds[offset + i])) return candidate
    }
    return piece(lo, tail)
  }

  const sepTokens = encodeTokens(separator).length
  const keep = maxTokens - sepTokens
  if (keep > 1) {
    let head = Math.max(1, Math.floor(keep * 0.6))
    let tail = Math.max(1, keep - head)
    while (head > 0 || tail > 0) {
      const left = slice(head).trimEnd()
      const right = slice(tail, true).trimStart()
      const out = left && right ? left + separator + right : left || right
      if (!out || countTokens(out) <= maxTokens) return out
      // A merge across a separator can push the joined text over budget.
      if (tail >= head && tail > 0) tail--
      else head--
    }
    return ''
  }
  for (let budget = maxTokens; budget > 0; budget--) {
    const out = slice(budget).trimEnd()
    if (!out || countTokens(out) <= maxTokens) return out
  }
  return ''
}

/** Vocabulary size of the vendored tokenizer (65,530 = rwkv_vocab_v20230424). */
export function vocabSize(): number {
  cached ??= load()
  return cached.vocab_size()
}
