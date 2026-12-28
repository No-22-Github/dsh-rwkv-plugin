import { LoopGuard } from './generator.ts'

const CLOSE_THINK = '</think>'
const MIN_WIDTH = 8
const MAX_WIDTH = 512
const MIN_REPEATS = 4
const MIN_SPAN = 384
const NUM_MIN_REPEATS = 8
const NUM_MIN_SPAN = 640
const TAIL_LIMIT = 8192
const CHECKPOINT_STEP = 16

function periodicSuffix(tail: string, minRepeats = MIN_REPEATS, minSpan = MIN_SPAN): boolean {
  if (tail.length < minSpan) return false
  const maxWidth = Math.min(MAX_WIDTH, Math.floor(tail.length / minRepeats))
  for (let width = MIN_WIDTH; width <= maxWidth; width++) {
    const count = Math.max(minRepeats, Math.ceil(minSpan / width))
    if (count * width > tail.length || tail.at(-1) !== tail.at(-1 - width)) continue
    const unit = tail.slice(-width)
    if (tail.slice(-2 * width, -width) !== unit || !/[\p{L}\p{N}]/u.test(unit)) continue
    if (tail.endsWith(unit.repeat(count))) return true
  }
  return false
}

export function hasPeriodicLoop(text: string, allowNumbered = true): boolean {
  const stripped = text.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '')
  const tail = stripped.replace(/\s+/g, ' ').trimStart().slice(-TAIL_LIMIT)
  // A space may complete the final period, including at the first checkpoint.
  if (periodicSuffix(tail) || (tail.endsWith(' ') && periodicSuffix(tail.trimEnd()))) return true
  if (!allowNumbered || tail.length < NUM_MIN_SPAN) return false
  const numTail = tail.replace(/\d+/g, '#')
  return periodicSuffix(numTail, NUM_MIN_REPEATS, NUM_MIN_SPAN)
    || (numTail.endsWith(' ') && periodicSuffix(numTail.trimEnd(), NUM_MIN_REPEATS, NUM_MIN_SPAN))
}

/** Check normalized prefixes, never transport boundaries. Keep only a bounded suffix. */
class PeriodicLoopGuard {
  private tail = ''
  private remaining = MIN_SPAN
  private fileTool = false

  finish(): boolean {
    return this.remaining !== CHECKPOINT_STEP && hasPeriodicLoop(this.tail, !this.fileTool)
  }

  write(char: string): boolean {
    if (/\s/.test(char)) {
      if (!this.tail || this.tail.endsWith(' ')) return false
      char = ' '
    }
    this.tail += char
    // Skip numbered-template detection for file-writing calls so legitimate
    // numbered code/test fixtures inside edit/write are never false-positived.
    if (!this.fileTool && this.tail.length <= 160 && /"name"\s*:\s*"(?:edit|write)(?:_file)?"/.test(this.tail)) {
      this.fileTool = true
    }
    // Never cut a surrogate pair at a checkpoint.
    if (--this.remaining > 0 || /[\uD800-\uDBFF]/.test(char)) return false
    this.remaining = CHECKPOINT_STEP
    this.tail = this.tail.slice(-TAIL_LIMIT)
    return hasPeriodicLoop(this.tail, !this.fileTool)
  }
}

/** A fresh open-think continuation switches detectors once, even across SSE frames. */
export class EditLoopGuard {
  private readonly thinking = new LoopGuard()
  private action?: PeriodicLoopGuard
  private closeLength = 0
  private quote = ''
  private escaped = false
  private previous = ''
  private highSurrogate = ''
  tripped = false

  constructor(mode: 'think' | 'action' = 'think') {
    if (mode === 'action') this.action = new PeriodicLoopGuard()
  }

  finish(): boolean {
    this.tripped ||= this.action?.finish() ?? false
    return this.tripped
  }

  write(text: string): boolean {
    return this.cutAt(text) !== undefined
  }

  // Track inline string examples only within one line. An apostrophe in
  // ordinary prose must not hide the actual end of thinking.
  private closesThinking(char: string): boolean {
    if (char === '\n' || char === '\r') this.quote = ''
    else if (!this.escaped) {
      if (this.quote === char) this.quote = ''
      else if (!this.quote && /["'`]/.test(char) && !(char === "'" && /[a-z0-9]/i.test(this.previous))) {
        this.quote = char
      }
    }
    this.previous = char
    this.escaped = !this.escaped && char === '\\'
    if (this.quote) this.closeLength = 0
    else if (char === CLOSE_THINK[this.closeLength]) this.closeLength++
    else this.closeLength = char === '<' ? 1 : 0
    return this.closeLength === CLOSE_THINK.length
  }

  /** UTF-16 offset immediately after the first triggering character in this delta. */
  cutAt(text: string): number | undefined {
    if (this.tripped) return 0
    for (let i = 0; i < text.length; i++) {
      const char = text[i]!
      if (this.action) {
        this.tripped = this.action.write(char)
      } else {
        if (this.closesThinking(char)) this.action = new PeriodicLoopGuard()
        if (/[\uD800-\uDBFF]/.test(char)) {
          if (this.highSurrogate && this.thinking.write(this.highSurrogate)) {
            this.tripped = true
            return i + 1
          }
          this.highSurrogate = char
          continue
        }
        this.tripped = this.thinking.write(this.highSurrogate + char)
        this.highSurrogate = ''
      }
      if (this.tripped) return i + 1
    }
    return undefined
  }
}
