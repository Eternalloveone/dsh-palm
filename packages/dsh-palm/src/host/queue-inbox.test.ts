import { expect, it } from 'vitest'
import { queueItemsOf, queueTokenOf, queueVersionForRead } from './queue-inbox.ts'

it('does not conflate distinct queued and steering commands with identical content', () => {
  const a = { id: 'a', rpcId: 'request-a', content: [{ type: 'text', text: '继续' }] }
  const b = { ...a, id: 'b', rpcId: 'request-b' }
  expect(queueItemsOf({ 'next-turn': [a], 'next-step': [b] }).map(x => x.id)).toEqual(['a', 'b'])
  expect(queueItemsOf({ 'next-turn': [a], 'next-step': [{ ...a, id: 'c' }] }).map(x => x.id)).toEqual(['c'])
})

it('detects equal-length edits without copying the text into the version token', () => {
  const a = [{ id: '1', text: '周一' }]
  const b = [{ id: '1', text: '周二' }]
  expect(queueTokenOf(a)).not.toContain('周一')
  const first = queueVersionForRead('edit', a)
  expect(queueVersionForRead('edit', a)).toBe(first)
  expect(queueVersionForRead('edit', b)).toBeGreaterThan(first)
})
