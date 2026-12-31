import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeTurn, callKey, type HistoryItem } from '../src/core/policy.ts'

const url = 'https://www.nps.gov/yell/planyourvisit/fees.htm'
const key = callKey('web_fetch', { url })
const message = 'Error: DeepSeek API error (HTTP 422): [SOURCE_NOT_VERIFIED] search first'
const sources = (link: string) => 'Sources:\n- [Fees & Passes](' + link + ') — Fees'
const fetchResult = (id: string, text = message, ok = false): HistoryItem[] => [
  { kind: 'call', name: 'web_fetch', args: { url }, id },
  { kind: 'result', name: 'web_fetch', text, ok, id },
]
const search = (id: string, text = sources(url), ok = true): HistoryItem[] => [
  { kind: 'call', name: 'web_search', args: { query: id }, id },
  { kind: 'result', name: 'web_search', text, ok, id },
]

test('a verified search result unlocks one previously unverified fetch', () => {
  const history = [...fetchResult('a'), ...search('b', sources(url + '#1'))]
  const state = analyzeTurn(history)
  assert.equal(state.epochKeyCounts.has(key), false)
  assert.equal(state.failedEpochs.has(key), false)
  assert.equal(analyzeTurn([...history, ...fetchResult('c'), ...search('d')]).epochKeyCounts.get(key), 1)
})

test('failed, masked or unrelated searches and other fetch outcomes do not unlock retries', () => {
  for (const history of [
    fetchResult('a'),
    ...[sources(url + '/'), sources(url + '?extra'), sources(url + 'x') + ' ' + url, url]
      .map(text => [...fetchResult('a'), ...search('b', text)]),
    [...fetchResult('a'), ...search('b', sources(url), false)],
    [...fetchResult('a', 'Error: HTTP 404'), ...search('b')],
    [...fetchResult('a', message, true), ...search('b')],
    [...search('b'), ...fetchResult('a')],
  ]) assert.equal(analyzeTurn(history).epochKeyCounts.get(key), 1)
  assert.equal(analyzeTurn([...fetchResult('a'), ...search('b')], { maskedCallIds: new Set(['b']) }).epochKeyCounts.get(key), 1)
})
