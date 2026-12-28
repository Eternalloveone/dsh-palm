import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarizeReplay } from './replay.mjs'

const budget = { firstContentMs: 2000, inputLatencyMs: 40, scrollFps: 55 }
const sample = { firstContentMs: 200, inputLatencyMs: 20, scrollFps: 60, mounted: 40, heapMiB: 12, nodes: 1000, gap: 0, peakMounted: 55, duplicates: 0 }
const pair = { cold: sample, warm: { ...sample, firstContentMs: 100 } }

test('separates cold and warm medians and reports noisy runs', () => {
  const outlier = { ...sample, firstContentMs: 2500, heapMiB: 20, scrollFps: 25 }
  const result = summarizeReplay([pair, pair, { ...pair, cold: outlier }], budget)
  assert.equal(result.cold.firstContentMs, 200)
  assert.equal(result.warm.firstContentMs, 100)
  assert.deepEqual(result.cold.failed, [])
  assert.equal(result.cold.runsOverBudget, 1)
  assert.equal(result.cold.maxHeapMiB, 20)
  assert.equal(result.warm.runsOverBudget, 0)
  assert.deepEqual(summarizeReplay([{ ...pair, cold: outlier }], budget).cold.failed, ['firstContentMs', 'scrollFps'])
})
test('rejects partial series and non-finite metrics', () => {
  assert.throws(() => summarizeReplay([], budget))
  assert.throws(() => summarizeReplay([{ cold: sample }], budget))
  assert.throws(() => summarizeReplay([{ ...pair, cold: { ...sample, heapMiB: NaN } }], budget))
})
test('a single bad render cannot be hidden by fast median timing', () => {
  for (const invalid of [{ mounted: 0 }, { duplicates: 1 }, { gap: 50 }]) {
    const result = summarizeReplay([pair, pair, { ...pair, warm: { ...sample, ...invalid } }], budget)
    assert.ok(result.warm.failed.includes('render'))
  }
})
