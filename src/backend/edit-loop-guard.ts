import { LoopGuard } from './generator.ts'

const CLOSE_THINK = '</think>'
const MIN_WIDTH = 8
const MAX_WIDTH = 512
const MIN_REPEATS = 4
const MIN_SPAN = 384
const TAIL_LIMIT = 8192
const CHECKPOINT_STEP = 16

function periodicSuffix(tail: string): boolean {
  if (tail.length < MIN_SPAN) return false
  const maxWidth = Math.min(MAX_WIDTH, Math.floor(tail.length / MIN_REPEATS))
  for (let width = MIN_WIDTH; width <= maxWidth; width++) {
    const count = Math.max(MIN_REPEATS, Math.ceil(MIN_SPAN / width))
    if (count * width > tail.length || tail.at(-1) !== tail.at(-1 - width)) continue
    const unit = tail.slice(-width)
    if (tail.slice(-2 * width, -width) !== unit || !/[\p{L}\p{N}]/u.test(unit)) continue
    if (tail.endsWith(unit.repeat(count))) return true
  }
  return false
}

export function hasPeriodicLoop(text: string): boolean {
  const stripped = text.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '')
  const tail = stripped.replace(/\s+/g, ' ').trimStart().slice(-TAIL_LIMIT)
  // A space may complete the final period, including at the first checkpoint.
  return periodicSuffix(tail) || (tail.endsWith(' ') && periodicSuffix(tail.trimEnd()))
}

/** Check normalized prefixes, never transport boundaries. Keep only a bounded suffix. */
class PeriodicLoopGuard {
  private tail = ''
  private remaining = MIN_SPAN

  finish(): boolean {
    return this.remaining !== CHECKPOINT_STEP && hasPeriodicLoop(this.tail)
  }

  write(char: string): boolean {
    if (/\s/.test(char)) {
      if (!this.tail || this.tail.endsWith(' ')) return false
      char = ' '
    }
    this.tail += char
    // Never cut a surrogate pair at a checkpoint.
    if (--this.remaining > 0 || /[\uD800-\uDBFF]/.test(char)) return false
    this.remaining = CHECKPOINT_STEP
    this.tail = this.tail.slice(-TAIL_LIMIT)
    return hasPeriodicLoop(this.tail)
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
