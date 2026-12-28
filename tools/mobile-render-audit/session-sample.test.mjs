import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyEntry } from './session-sample.mjs'

test('a missing non-empty chat fails on its own, even if other entries painted', async () => {
  await assert.rejects(verifyEntry('chat', 0, 'empty'), /消息行/)
  await assert.rejects(verifyEntry('empty', 1, 'empty'), /空会话/)
})
test('a designated blank must be confirmed by both host and rendered state', async () => {
  const page = { evaluate: async () => true }
  const history = async () => ({ ok: true, value: { events: [], hasMore: false } })
  assert.equal(await verifyEntry('empty', 0, 'empty', page, history), false)
  for (const value of [{ events: [{ event: { type: 'user/message' } }], hasMore: false },
    { events: [], hasMore: true }, { events: [], hasMore: false, stale: true }]) {
    await assert.rejects(verifyEntry('empty', 0, 'empty', page, async () => ({ ok: true, value })))
  }
  await assert.rejects(verifyEntry('empty', 0, 'empty', { evaluate: async () => false }, history))
  assert.equal(await verifyEntry('chat', 10, 'empty', page, history), true)
})
