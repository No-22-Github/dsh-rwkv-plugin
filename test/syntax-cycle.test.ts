import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_HARNESS, decideStep, type GenerationTrace, type HarnessConfig } from '../src/core/agent.ts'
import { analyzeTurn, type HistoryItem } from '../src/core/policy.ts'
import { createEditGuards, editGuardHooks } from '../src/edit-modes/guards.ts'
import { isFoldedUnreadPath, setFoldedUnreadPaths } from '../src/edit-modes/folded-read-guard.ts'
import { SyntaxCycle } from '../src/edit-modes/syntax-cycle.ts'
import { installEditModeHooks } from '../src/edit-modes/index.ts'
import { buildCatalog } from '../src/core/tools.ts'

const tools = buildCatalog(['read', 'write', 'edit'].map(name => ({
  name, description: '', parameters: { properties: {
    file_path: { type: 'string' }, ...(name === 'write' ? { content: { type: 'string' } } : {}),
  } },
})),
  { mode: 'mapped', names: 'dsh' })
const config: HarnessConfig = {
  ...DEFAULT_HARNESS, thinking: 'full', maxSteps: 30, duplicateGateMode: 'bounded',
  historyEmptyThink: false, worklist: { budgetTokens: 22500 },
}
const user = { kind: 'user', text: 'Update my counter.' } as const
const file_path = 'counter.json'
const before = '{"n":0}\n'
const read = { file_path }
const write = { file_path, content: '{"n":1,}' }
const receipt = '<path>/project/counter.json</path>\n<type>file</type>\n<content>\n1: {"n":0}\n\n(End of file - total 1 lines)\n</content>'
const failure = 'Error: Your write to /project/counter.json was NOT applied: it contains a syntax error (JSON: unexpected token). Fix content (check parentheses, braces, quotes, indentation, and column structure) and try again.'
const action = (name: string, args: object) => '>Continue.</think><tool_call>' + JSON.stringify({ name, arguments: args })
const corrected = action('write', { file_path, content: '{"n":1}' })

function pair(i: number, error = failure, text = receipt): HistoryItem[] {
  return [
    { kind: 'call', name: 'read', id: 'r' + i, args: read },
    { kind: 'result', name: 'read', id: 'r' + i, ok: true, text },
    { kind: 'call', name: 'write', id: 'w' + i, args: write },
    { kind: 'result', name: 'write', id: 'w' + i, ok: false, text: error },
  ]
}

async function decision(history: HistoryItem[], proof?: (h: readonly HistoryItem[]) => Promise<boolean>,
  overrides: Partial<HarnessConfig> = {}, text = corrected) {
  const traces: GenerationTrace[] = []
  const full: (string | undefined)[] = []
  const hooks = {
    unchangedSyntaxCycle: proof,
    wireStart: (event: { fullPrompt?: string }) => full.push(event.fullPrompt),
    trace: (trace: GenerationTrace) => traces.push(trace),
  }
  const step = await decideStep({
    config: { ...config, ...overrides }, tools, history, hooks,
    generator: { generate: async () => ({ text, finish: 'stop' as const, ...(text.includes('<tool_call>') ? { stop: '</tool_call>' } : {}) }) },
  })
  return { step, traces, prompt: traces[0]!.prompt, full: full[0] }
}

test('two alternating syntax rejections bypass the existing duplicate gate and get a shorter next decision reminder', async () => {
  const history = [user, ...pair(1), ...pair(2)]
  const state = analyzeTurn(history)
  assert.equal(state.steps, 4)
  assert.equal(state.consecutiveFailures, 1)
  const reread = await decision(history, undefined, {}, action('read', read))
  assert.equal(reread.traces[0]!.outcome, 'run')
  const latestRead = [...history, ...pair(3).slice(0, 2)]
  const retried = await decision(latestRead, undefined, {}, action('write', write))
  assert.equal(retried.traces[0]!.outcome, 'run')
  const baseline = await decision(history)
  const next = await decision(history, async () => true)
  assert.match(next.prompt, /same write twice/i)
  assert.match(next.prompt, /fix the syntax/i)
  assert.match(next.full!, /same write twice/i)
  assert.doesNotMatch(baseline.prompt, /same write twice/i)
  assert.deepEqual(next.step.decision, baseline.step.decision)
  assert.equal(next.traces.length, 1)
  assert.equal(next.traces[0]!.outcome, 'run')
  const delta = baseline.step.promptTokens - next.step.promptTokens
  assert.ok(delta > 0)
  assert.equal(delta, baseline.traces[0]!.worklist!.promptTokens - next.traces[0]!.worklist!.promptTokens)
})

async function observed(first = write, firstSource = before, firstTarget = 'canonical') {
  const state = { text: firstSource, targetKey: firstTarget, reads: 0, target: '/project/counter.json', fail: false }
  const fs = {
    resolve: async () => ({ displayPath: state.target, targetKey: state.targetKey }),
    processPath: () => state.target,
    readText: async () => {
      state.reads++
      if (state.fail) throw new Error('Unavailable')
      return state.text
    },
  }
  const proof = new SyntaxCycle(() => fs)
  let execute!: (exec: unknown, next: () => Promise<unknown>) => Promise<{ isError: boolean; content: { text: string }[] }>
  installEditModeHooks({
    on: (_name: string, fn: typeof execute) => { execute = fn },
    get: (key: string) => key === 'fs' ? fs : undefined,
  }, {
    providers: () => ['rwkv'], editMode: () => 'tolerant', guards: () => true, outputRepairs: () => true,
    syntaxCycle: () => proof,
  })
  const run = async (i: number, args: typeof write) => {
    const result = await execute({
      name: 'write', callId: 'w' + i, arguments: args,
      agent: { session: { header: { id: 's' } }, options: { provider: 'rwkv' } },
    }, async () => { throw new Error('invalid write was not rejected') })
    const error = result.content[0]!.text
    assert.equal(result.isError, true)
    assert.match(error, /^Error: Your write .* contains a syntax error/)
    return error
  }
  const firstError = await run(1, first)
  state.text = before
  state.targetKey = 'canonical'
  const secondError = await run(2, write)
  const history = [user, ...pair(1, firstError), ...pair(2, secondError)]
  const verify = (h: readonly HistoryItem[]) => proof.unchanged('s', h, '/project')
  return { state, history, proof, verify, secondError }
}

test('real refusals and a fresh matching complete read permit exactly one decision change', async () => {
  const { state, history, verify } = await observed()
  assert.equal(state.reads, 2)
  const off = await decision(history)
  const on = await decision(history, verify)
  assert.equal(state.reads, 3)
  assert.match(on.prompt, /same write twice/i)
  assert.deepEqual(on.step.decision, off.step.decision)
  assert.equal(on.step.generations, 1)
  assert.equal(off.prompt.split('User: ').slice(0, -1).join(), on.prompt.split('User: ').slice(0, -1).join())
  const reread = await decision(history, verify, {}, action('read', read))
  assert.equal(reread.traces[0]!.outcome, 'run')
  assert.deepEqual(await decision([...history, ...pair(3).slice(0, 2)], verify),
    await decision([...history, ...pair(3).slice(0, 2)]))
})

test('fail closed on mismatched calls, edited content, intervening tools, user boundaries and clipped receipts', async () => {
  const { history, verify, state, secondError } = await observed()
  function update(i: number, delta: Record<string, unknown>): HistoryItem[] {
    return history.map((x, j) => j === i ? { ...x, ...delta } as HistoryItem : x)
  }
  for (const changed of [
    history.slice(1), history.slice(-4), history.slice(0, 5),
    [...history.slice(0, 5), user, ...history.slice(5)],
    [...history.slice(0, 5), ...pair(3).slice(0, 2), ...history.slice(5)],
    [...history.slice(0, 5), { kind: 'note' as const, text: 'Different context' }, ...history.slice(5)],
    update(2, { ok: false }), update(4, { ok: true }), update(6, { ok: false }), update(8, { ok: true }),
    update(2, { text: receipt + ' ' }), update(6, { text: '[Old tool output folded]' }),
    update(3, { id: 'different' }), update(5, { args: { ...read, offset: 1 } }),
    update(8, { text: secondError + ' ' }), update(7, { args: { ...write, content: write.content + ' ' } }),
    update(3, { args: { ...write, file_path: '/other/counter.json' } }),
    update(1, { args: { file_path: '../counter.json' } }), update(3, { name: 'edit' }),
    update(5, { name: 'bash' }), update(8, { name: 'edit' }), update(1, { id: 'w1' }),
    [user, ...pair(1, 'Error: Permission denied'), ...pair(2, 'Error: Permission denied')],
  ]) assert.equal(await verify(changed), false)
  assert.equal(state.reads, 2)
  for (const text of [receipt.replace('/project/', '/other/'), receipt.replace('0', '1'), '[Old tool output folded]',
    receipt.replace('(End of file - total 1 lines)', '(Output capped. Showing lines 1-1. Use offset=2 to continue.)')]) {
    assert.equal(await verify([user, ...pair(1, secondError, text), ...pair(2, secondError, text)]), false)
  }
})

test('no intervention after a new source, changed target, altered first payload, missing file or lost proof', async () => {
  for (const prior of [await observed(write, before.trim()), await observed(write, before, 'other'),
    await observed({ ...write, content: write.content + ' ' })]) {
    assert.equal(await prior.verify(prior.history), false)
  }
  const { history, state, proof, verify } = await observed()
  assert.equal(await proof.unchanged('other', history, '/project'), false)
  assert.equal(await proof.unchanged('s', history), false)
  state.text = before.trim()
  assert.equal(await verify(history), false)
  state.text = before
  state.targetKey = 'elsewhere'
  assert.equal(await verify(history), false)
  state.targetKey = 'canonical'
  state.fail = true
  assert.equal(await verify(history), false)
  state.fail = false
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(proof.unchanged('s', history, '/project', controller.signal), { name: 'AbortError' })
  const pending = verify(history)
  proof.clear('s')
  assert.equal(await pending, false)
  assert.equal(await verify(history), false)
})

test('disabled or incompatible controls, folded history and the final answer budget never gain a reminder', async () => {
  const { history, verify, state } = await observed()
  for (const overrides of [
    { guards: false }, { outputRepairs: false }, { duplicateGateMode: 'adjacent' }, { duplicateGateMode: 'off' },
    { postToolReminderMode: 'none' }, { maxSteps: 4 },
    { worklist: { budgetTokens: 100, hardCapTokens: 200, exemptResultTokens: 0, keepRecentPairs: 0 } },
  ] as Partial<HarnessConfig>[]) {
    const text = '>Stop.</think>Done.'
    const off = await decision(history, undefined, overrides, text)
    assert.deepEqual(await decision(history, verify, overrides, text), off)
  }
  assert.equal(state.reads, 2)
  for (const worklist of [undefined, config.worklist]) {
    const result = await decision(history, verify, { postToolReminderMode: 'failure_only', worklist })
    assert.match(result.prompt, /same write twice/i)
  }
})

test('the fifth failed write suppresses retry hints without changing duplicate gate precedence', async () => {
  const history = [user, ...[1, 2, 3, 4, 5].flatMap(i => pair(i))]
  for (const text of [corrected, action('write', write)]) {
    const result = await decision(history, async () => assert.fail('no proof needed at the cap'), {}, text)
    assert.doesNotMatch(result.prompt, /same write twice/i)
    assert.equal(result.traces[0]!.outcome, text === corrected ? 'closeout' : 'rejected blocked')
    assert.equal(result.step.decision.type, 'final')
    assert.deepEqual(result, await decision(history, undefined, {}, text))
  }
  const other = await decision(history, undefined, {}, action('write', { file_path: 'other.json', content: '{}' }))
  assert.equal(other.traces[0]!.outcome, 'run')
})

test('host and step hooks share live switches and clear only the selected session', async () => {
  let enabled = false
  let mode: 'bounded' | 'adjacent' | 'off' = 'bounded'
  const fs = {
    resolve: async () => ({ displayPath: file_path, targetKey: file_path }),
    readText: async () => before,
  }
  const guards = createEditGuards(() => fs, {
    editMode: () => 'tolerant', guards: () => true, outputRepairs: () => true,
    duplicateGateMode: () => mode, editMissGuard: () => enabled, syntaxCycleHint: () => enabled,
  })
  const hooks = (session?: string) => editGuardHooks(guards.active(), session, '/project')
  assert.deepEqual(hooks('a'), {})
  enabled = true
  assert.deepEqual(hooks(), {})
  assert.ok(hooks('a').unchangedSyntaxCycle)
  assert.equal(guards.host.syntaxCycle(), guards.active().syntaxCycle)
  const args = { file_path, old_string: 'missing text', new_string: 'fixed' }
  for (const session of ['a', 'b']) {
    guards.host.missGuard()!.remember(session, await fs.resolve(), before, args.old_string)
    setFoldedUnreadPaths(session, [file_path])
  }
  guards.clear('a')
  assert.equal(isFoldedUnreadPath('a', [file_path]), false)
  assert.equal(isFoldedUnreadPath('b', [file_path]), true)
  assert.equal(await hooks('a').unchangedEditMiss!(args), false)
  assert.equal(await hooks('b').unchangedEditMiss!(args), true)
  guards.clear('b')
  mode = 'adjacent'
  assert.equal(guards.host.syntaxCycle(), undefined)
  assert.ok(hooks('a').unchangedEditMiss)
  mode = 'off'
  assert.deepEqual(hooks('a'), {})
})
