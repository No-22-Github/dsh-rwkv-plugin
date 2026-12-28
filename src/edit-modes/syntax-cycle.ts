// Match only two real incremental syntax refusals and their intervening reread.
// Keep fingerprints, not file bodies. History alone can never authorize a new FS lookup.
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { callKey, currentTurnStart, type HistoryItem } from '../core/policy.ts'
import type { Args } from '../core/tools.ts'

interface Target { readonly targetKey?: string; readonly displayPath: string }
interface Reader {
  resolve(path: string, options: { cwd?: string; signal?: AbortSignal }): Promise<Target>
  readText(target: Target, signal?: AbortSignal): Promise<string>
  processPath(target: Target): string
}

const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
interface Refusal { id: string; previous?: string; request: string; target: string; contents: string }

// Require DSH's complete numbered read, including path and EOF. Any cap,
// excerpt, masked result, omitted line, or unknown presentation fails closed.
function fullRead(path: string, text: string): string {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const body = lines.map((line, i) => `${i + 1}: ${line.replace(/\r$/, '')}\n`).join('')
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${body}${body ? '\n' : ''}(End of file - total ${lines.length} lines)\n</content>`
}

export class SyntaxCycle {
  private readonly sessions = new Map<string, Refusal>()
  private readonly reader: () => Reader | undefined

  constructor(reader: () => unknown) {
    this.reader = reader as () => Reader | undefined
  }

  clear(session: string): void {
    this.sessions.delete(session)
  }

  remember(session: string | undefined, id: string | undefined, args: Args, target: Target,
    before: string | undefined, message: string): void {
    if (!session || !id || !target.targetKey || before === undefined || Object.keys(args).length !== 2) return
    const last = this.sessions.get(session)
    const value: Refusal = { id, request: hash(callKey('write', args), message),
      target: hash(target.targetKey), contents: hash(before) }
    if (last && last.request === value.request && last.target === value.target && last.contents === value.contents) {
      value.previous = last.id
    }
    this.sessions.delete(session)
    this.sessions.set(session, value)
    if (this.sessions.size > 512) this.sessions.delete(this.sessions.keys().next().value!)
  }

  async unchanged(session: string, history: readonly HistoryItem[], cwd?: string, signal?: AbortSignal): Promise<boolean> {
    const record = this.sessions.get(session)
    if (!record?.previous || history.length < 9) return false
    const start = currentTurnStart(history)
    if (history[start]?.kind !== 'user' || start >= history.length - 8) return false
    const [a, ra, b, rb, c, rc, d, rd] = history.slice(-8)
    if (a?.kind !== 'call' || b?.kind !== 'call' || c?.kind !== 'call' || d?.kind !== 'call'
        || ra?.kind !== 'result' || rb?.kind !== 'result' || rc?.kind !== 'result' || rd?.kind !== 'result') return false
    if (![a, ra, c, rc].every(t => t.name === 'read') || ![b, rb, d, rd].every(t => t.name === 'write')
        || !a.id || !c.id || new Set([a.id, b.id, c.id, d.id]).size !== 4
        || a.id !== ra.id || b.id !== rb.id || c.id !== rc.id || d.id !== rd.id
        || b.id !== record.previous || d.id !== record.id || ra.ok !== true || rc.ok !== true || rb.ok !== false || rd.ok !== false
        || ra.text !== rc.text || rb.text !== rd.text
        || !ra.text.startsWith('<path>') || !/\n\(End of file - total \d+ lines\)\n<\/content>$/.test(ra.text)) return false
    const file = d.args.file_path
    if (typeof file !== 'string' || !file || (!cwd && !isAbsolute(file)) || a.args.file_path !== file
        || Object.keys(a.args).length !== 1 || Object.keys(d.args).length !== 2 || typeof d.args.content !== 'string'
        || callKey(a.name, a.args) !== callKey(c.name, c.args) || callKey(b.name, b.args) !== callKey(d.name, d.args)
        || hash(callKey(d.name, d.args), rd.text) !== record.request) return false
    try {
      const fs = this.reader()
      if (!fs) return false
      const target = await fs.resolve(file, { cwd, signal })
      if (!target.targetKey || hash(target.targetKey) !== record.target) return false
      const current = await fs.readText(target, signal)
      signal?.throwIfAborted()
      return record === this.sessions.get(session) && current.length <= ra.text.length && hash(current) === record.contents
        && ra.text === fullRead(fs.processPath(target), current)
    } catch {
      signal?.throwIfAborted()
      return false
    }
  }
}
