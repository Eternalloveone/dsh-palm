import { describe, it, expect, vi } from 'vitest'
import { searchHostPage, readPosition, storePosition } from './session-search.ts'

describe('宿主搜索兼容', () => {
  it('宿主忽略 signal 时超时返回，防止拖住本地命中', async () => {
    vi.useFakeTimers()
    try {
      let observed: AbortSignal | undefined
      const task = searchHostPage(async function* (_, signal) {
        observed = signal
        await new Promise(() => {})
        yield { type: 'done', available: true, complete: true, hasMore: false }
      }, '消息', [], new AbortController().signal)
      await vi.advanceTimersByTimeAsync(1801)
      expect(await task).toBeUndefined()
      expect(observed?.aborted).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('限制游标生命周期和插件实例，续页失败可重试', () => {
    vi.useFakeTimers()
    try {
      const proxy = {}
      const position = { seen: ['hidden'] }
      const cursor = storePosition(proxy, '关键词', position)
      expect(readPosition({}, '关键词', cursor)).toBeUndefined()
      expect(readPosition(proxy, '关键词', cursor)).toEqual(position)
      expect(readPosition(proxy, '关键词', cursor)).toEqual(position)
      vi.advanceTimersByTime(300_001)
      expect(readPosition(proxy, '关键词', cursor)).toBeUndefined()
    } finally { vi.useRealTimers() }
  })
})
