import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sandboxPolicyFor } from '../src/dsh-host.ts'
import { introducedSyntaxError } from '../src/syntax-check.ts'
import { applyResultBudget, capReadResult, spillNotice, spillText, toolResultTokens, RESULT_TOKEN_BUDGET } from '../src/result-budget.ts'
import { toolResponse } from '../src/core/prompt.ts'
import { countTokens, vocabSize } from '../src/tokenizer.ts'

const webFetch = (body: string) => toolResponse('web_fetch', true, body)

test('syntax check: only errors the edit introduces', async () => {
  assert.equal(await introducedSyntaxError('x = 1\n', 'x = 1\n', 'a.py'), undefined)
  assert.match(String(await introducedSyntaxError('def f():\n    return 1\n', 'def f():\nreturn 1\n', 'a.py')), /IndentationError: .*\(line 2\)/)
  assert.equal(await introducedSyntaxError('def f(:\n', 'def g(:\n', 'a.py'), undefined, 'already broken: not blocked')
  assert.match(String(await introducedSyntaxError('let a = 1\n', 'let a = (1\n', 'a.js')), /SyntaxError/)
  assert.match(String(await introducedSyntaxError('{"a":1}', '{"a":1,}', 'a.json')), /^JSON: /)
  assert.match(String(await introducedSyntaxError('if true; then :; fi\n', 'if true; then :;\n', 'a.sh')), /syntax error|unexpected/)
  assert.equal(await introducedSyntaxError('a', 'b(', 'notes.txt'), undefined, 'unknown extension: unchecked')
})

test('result budget: spill keeps head and tail and names the file', () => {
  const text = `HEAD${'x'.repeat(40_000)}TAIL`
  const out = spillText(text, RESULT_TOKEN_BUDGET, bytes => spillNotice(bytes, '/spill/web_fetch.txt', 'Read it with read.'), webFetch)
  assert.ok(toolResultTokens('web_fetch', out) <= RESULT_TOKEN_BUDGET, `${toolResultTokens('web_fetch', out)} tokens`)
  assert.ok(out.startsWith('HEAD') && out.includes('TAIL\n\n(Omitted '))
  assert.match(out, /\n\n\[\.\.\.\]\n\n/)
  assert.match(out, /\(Omitted \d+ bytes\. Full formatted result stored at: \/spill\/web_fetch\.txt\. Read it with read\.\)$/)
  const head = out.slice(0, out.indexOf('\n\n[...]\n\n'))
  const tail = out.slice(out.indexOf('\n\n[...]\n\n') + 9, out.lastIndexOf('\n\n(Omitted'))
  assert.equal(Number(/Omitted (\d+) bytes/.exec(out)?.[1]) + head.length + tail.length, text.length)
})

test('result budget: read is shortened at a line with a continuation footer', () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `${i + 1}: ${'y'.repeat(40)}`)
  const text = `<path>/w/big.txt</path>\n<type>file</type>\n<content>\n${lines.join('\n')}\n\n(End of file - total 2000 lines)\n</content>`
  const out = capReadResult(text, RESULT_TOKEN_BUDGET, webFetch)
  assert.ok(out !== undefined)
  assert.ok(toolResultTokens('read', out) <= RESULT_TOKEN_BUDGET)
  const shown = /Showing lines 1-(\d+) of 2000\. Use offset=(\d+) to continue\.\)\n<\/content>$/.exec(out)
  assert.ok(shown, out.slice(-200))
  assert.equal(Number(shown[2]), Number(shown[1]) + 1)
  assert.ok(out.includes(`\n${shown[1]}: y`) && !out.includes(`\n${Number(shown[1]) + 1}: y`))
  assert.equal(capReadResult(text.slice(0, 500), RESULT_TOKEN_BUDGET, webFetch), undefined, 'short results untouched')
})

test('result budget: read footer keeps the total when DSH gave one', () => {
  const lines = Array.from({ length: 900 }, (_, i) => `${i + 1}: ${'z'.repeat(40)}`)
  const wrap = (footer: string) => `<path>/w/f.txt</path>\n<type>file</type>\n<content>\n${lines.join('\n')}\n\n${footer}\n</content>`
  // read's own line-limit footer (offset/limit given): the total survives the cut.
  assert.match(capReadResult(wrap('(Showing lines 1-900 of 4000. Use offset=901 to continue.)'), RESULT_TOKEN_BUDGET, webFetch)!, /\(Showing lines 1-\d+ of 4000\. Use offset=\d+ to continue\.\)\n<\/content>$/)
  // read's byte cap: no total known, DSH's byte-cap wording.
  assert.match(capReadResult(wrap('(Output capped. Showing lines 1-900. Use offset=901 to continue.)'), RESULT_TOKEN_BUDGET, webFetch)!, /\(Output capped\. Showing lines 1-\d+\. Use offset=\d+ to continue\.\)\n<\/content>$/)
})

test('result budget: the read hook returns bounded content', async () => {
  let listener: ((exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  applyResultBudget({
    on: (_event: string, l: typeof listener) => { listener = l },
    get: () => undefined,
  }, { providers: () => ['rwkv'] })
  const exec = { name: 'read', callId: 'c1', agent: { options: { provider: 'rwkv' } } }
  const lines = Array.from({ length: 2000 }, (_, i) => `${i + 1}: ${'y'.repeat(40)}`)
  const text = `<path>/w/big.txt</path>\n<type>file</type>\n<content>\n${lines.join('\n')}\n\n(End of file - total 2000 lines)\n</content>`
  const decision = await listener!(exec, { content: [{ type: 'text', text }] }, async () => ({ kind: 'accept' })) as { content: { text: string }[] }
  const last = Number(/Showing lines 1-(\d+) of 2000/.exec(decision.content[0]!.text)?.[1])
  assert.ok(last > 0 && last < 2000)
})

// Real RWKV World token counts (rwkv-tokenizer-go, rwkv_vocab_v20230424) of each
// text inside <tool_response>{"ok":true,"tool":"web_fetch","result":...}</tool_response>.
const MEASURED: Record<string, { text: string; tokens: number }> = {
  "english": {
    "text": "Fetched https://docs.python.org/3/library/csv.html (HTTP 200)\n\nThe csv module implements classes to read and write tabular data in CSV format. It allows programmers to say, \"write this data in the format preferred by Excel,\" without knowing the precise details of the CSV format used by Excel.\n\n| Parameter | Default |\n|---|---|\n| delimiter | ',' |\n| quotechar | '\"' |\n",
    "tokens": 126
  },
  "chinese": {
    "text": "根据国家统计局发布的数据，2025年全国居民人均可支配收入为43377元，比上年名义增长5.3%。分城乡看，城镇居民人均可支配收入56502元，农村居民人均可支配收入23119元。",
    "tokens": 106
  },
  "code": {
    "text": "<path>/app/src/tool.py</path>\n<type>file</type>\n<content>\n1: import tempfile\n2: \n3: def generate(render):\n4:     folder = tempfile.mkdtemp()\n5:     return render(folder)\n\n(End of file - total 5 lines)\n</content>",
    "tokens": 107
  },
  "digits": {
    "text": "SKU00003,WH-C,530,retired\nSKU00004,WH-B,367,retired\n0x7f3a9c2e 0x7f3a9c30 1734567890123 3.14159265358979\n",
    "tokens": 95
  }
}

test('result budget: the tokenizer reproduces the recorded RWKV World counts exactly', () => {
  for (const [name, { text, tokens }] of Object.entries(MEASURED)) {
    const counted = toolResultTokens('web_fetch', text)
    assert.equal(counted, tokens, `${name}: counted ${counted}, recorded ${tokens}`)
  }
})

test('tokenizer: vendored WASM is the World vocabulary the corpora were counted with', () => {
  assert.equal(vocabSize(), 65_530)
  assert.equal(countTokens('你好，RWKV！'), 6)
  assert.equal(countTokens(''), 0)
  for (const { text } of Object.values(MEASURED)) assert.equal(countTokens(text) > 0, true)
})

test('tolerant edit: the write carries the session sandbox policy, never the deployment fallback', () => {
  const asked: ({ session?: object } | undefined)[] = []
  const service = {
    resolve(request?: { session?: object }) {
      asked.push(request)
      return { mode: 'workspace-write', workspaceRoot: '/ws' }
    },
  }
  const session = { id: 's1' }
  assert.deepEqual(sandboxPolicyFor(service, session), { mode: 'workspace-write', workspaceRoot: '/ws' })
  assert.equal(asked[0]?.session, session)
  sandboxPolicyFor(service, undefined)
  assert.deepEqual(asked[1], {})
  assert.equal(sandboxPolicyFor(undefined, session), undefined)
})
