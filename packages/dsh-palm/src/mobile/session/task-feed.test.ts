import { beforeEach, describe, expect, it, vi } from 'vitest'
const api = vi.hoisted(() => ({
  listSessions: vi.fn(),
  runningSessions: vi.fn(),
  readChat: vi.fn(),
}))
vi.mock('../api.ts', () => api)

import { loadSessionMetaFromLog } from './task-feed.ts'

describe('loadSessionMetaFromLog（归档会话标题兜底）', () => {
  beforeEach(() => {
    api.readChat.mockReset()
  })

  it('归档会话不在 session.list 里：从 readChat 的 projections 读 title + workingDirectory', async () => {
    api.readChat.mockResolvedValue({
      rows: [],
      projections: { values: { title: '排查电脑操作失败原因', workingDirectory: 'C:\\Users\\Administrator\\.dsh\\workspace' } },
    })
    const meta = await loadSessionMetaFromLog(['session-3a0b380f-50e5-4975-b896-ae19fbc352a7'])
    expect(api.readChat).toHaveBeenCalledWith('session-3a0b380f-50e5-4975-b896-ae19fbc352a7', undefined, 1)
    expect(meta.get('session-3a0b380f-50e5-4975-b896-ae19fbc352a7')).toEqual({
      title: '排查电脑操作失败原因',
      cwd: 'C:\\Users\\Administrator\\.dsh\\workspace',
    })
  })

  it('日志读不到/没标题：不抛错、不放进 map，其他 id 照常返回', async () => {
    api.readChat.mockImplementation(async (id: string) => {
      if (id === 'gone') throw new Error('reading failed')
      return { rows: [], projections: { values: { title: '真标题' } } }
    })
    const meta = await loadSessionMetaFromLog(['gone', 'live'])
    expect(meta.has('gone')).toBe(false)
    expect(meta.get('live')).toEqual({ title: '真标题' })
  })
})
