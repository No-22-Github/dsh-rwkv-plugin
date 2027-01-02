import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const headless = readFileSync(new URL('../scripts/headless.ts', import.meta.url), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  exports?: Record<string, string>
  engines?: Record<string, string>
}

test('bundle: retired tools have no preset mounts or package exports', () => {
  assert.doesNotMatch(patch, /edit_lines|todo_plan|todo_update|rwkv-edit-lines|rwkv-todo|dsh-rwkv-plugin\/(?:line-edit|todo)/)
  assert.equal(manifest.exports?.['./line-edit'], undefined)
  assert.equal(manifest.exports?.['./todo'], undefined)
})

test('bundle: DSH 0.4.x engine range and headless native tool registry patch', () => {
  assert.equal(manifest.engines?.dsh, '>=0.2.2-alpha.3 <0.5.0')
  assert.match(headless, /'- id: tool-registry-native',\s*'  disabled: false'/)
  assert.match(headless, /'- id: tool-registry-ptc',\s*'  disabled: true'/)
})

test('bundle: the developer panel switches auto-fold on live fields', () => {
  const schema = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(schema, /line-edit|relayBudget|worklist(?:MinFold|ImmediatePriorFold|InPlaceMask)/)
  assert.match(schema, /z\.union\(\['auto-fold', 'full'\]\)/)
  assert.match(schema, /z\.union\(\['tolerant', 'literal'\]\)/)
  const editMode = schema.slice(schema.indexOf('editMode: z.union'))
  assert.ok(editMode.slice(0, 400).includes('.volatile()'), 'editMode must be volatile, or switching edit modes needs a reload')
  const historyMode = schema.slice(schema.indexOf('historyMode: z.union'))
  assert.ok(historyMode.slice(0, 500).includes('.volatile()'), 'historyMode must be volatile, or the switch needs a reload')
  const worklistBudget = schema.slice(schema.indexOf('worklistBudgetTokens: z.natural'))
  assert.ok(worklistBudget.slice(0, 300).includes('.volatile()'), 'worklistBudgetTokens must be volatile')
  const worklistKeep = schema.slice(schema.indexOf('worklistKeepRecentPairs: z.natural'))
  assert.ok(worklistKeep.slice(0, 300).includes('.volatile()'), 'worklistKeepRecentPairs must be volatile')
  const panel = readFileSync(new URL('../src/client/DeveloperPanel.tsx', import.meta.url), 'utf8')
  assert.ok(panel.includes("set('editMode'"), 'the panel writes editMode')
  assert.ok(panel.includes("editMode: 'tolerant'"), 'the panel defaults editMode to tolerant')
  assert.ok(panel.includes("set('historyMode'"), 'the panel writes historyMode')
  assert.ok(panel.includes("historyMode: 'auto-fold'"), 'the panel defaults historyMode to auto-fold')
  assert.ok(panel.includes("set('worklistBudgetTokens'"), 'the panel writes the worklist budget')
  assert.ok(panel.includes("set('worklistKeepRecentPairs'"), 'the panel writes worklistKeepRecentPairs')
  assert.ok(panel.includes('worklistBudgetTokens: DEFAULT_WORKLIST_BUDGET_TOKENS'))
  assert.ok(panel.includes('worklistEpochTargetTokens: DEFAULT_WORKLIST_EPOCH_TARGET_TOKENS'))
  assert.ok(panel.includes('worklistKeepRecentPairs: DEFAULT_AUTOFOLD_KEEP_RECENT_PAIRS'))
  const compressRequest = schema.slice(schema.indexOf('compressRequest: z.boolean'))
  assert.ok(compressRequest.slice(0, 300).includes('.volatile()'), 'compressRequest must be volatile')
  assert.ok(panel.includes("set('compressRequest'"), 'the panel writes compressRequest')
  assert.ok(panel.includes('compressRequest: DEFAULT_COMPRESS_REQUEST'), 'the panel defaults compressRequest to false')
})
