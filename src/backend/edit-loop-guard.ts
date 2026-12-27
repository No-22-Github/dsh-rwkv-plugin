import { LoopGuard } from './generator.ts'

// Only the canonical DSH edit prefix is eligible. A null token consumes
// one nonempty JSON string. Do not repair, reorder or search for fields.
const PREFIX = [
  '<tool_call>', '{', '"name"', ':', '"edit"', ',', '"arguments"', ':', '{',
  '"file_path"', ':', null, ',', '"old_string"', ':', null, ',', '"new_string"', ':', '"',
]

/** Consume a full-thinking continuation up to the opening quote of new_string. */
function* replacementStart(): Generator<void, boolean, string> {
  if ((yield) !== '>') return false
  let tail = ''
  while (tail !== '</think>') {
    tail = (tail + (yield)).slice(-8)
    if (tail.endsWith('<think>')) return false
  }
  for (const token of PREFIX) {
    let ch = yield
    while (/[ \t\r\n]/.test(ch)) ch = yield
    if (token !== null) {
      if (ch !== token[0]) return false
      for (let i = 1; i < token.length; i++) if ((yield) !== token[i]) return false
      continue
    }
    if (ch !== '"') return false
    let value = ch
    while (true) {
      ch = yield
      value += ch
      if (ch === '"') break
      if (ch === '\\') value += yield
    }
    try {
      if (JSON.parse(value) === '') return false
    } catch {
      return false
    }
  }
  return true
}

/** Isolate old and new text exactly once. Each side retains the full loop check. */
export class EditLoopGuard {
  private guard = new LoopGuard()
  private prefix: ReturnType<typeof replacementStart> | undefined

  constructor() {
    this.prefix = replacementStart()
    this.prefix.next()
  }

  write(text: string): boolean {
    if (this.prefix) {
      for (let i = 0; i < text.length; i++) {
        const step = this.prefix.next(text[i]!)
        if (!step.done) continue
        this.prefix = undefined
        if (!step.value) break
        if (this.guard.write(text.slice(0, i + 1))) return true
        this.guard = new LoopGuard()
        return this.guard.write(text.slice(i + 1))
      }
    }
    return this.guard.write(text)
  }
}
