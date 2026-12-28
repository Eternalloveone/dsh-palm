// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TasksView } from './TasksView.tsx'

const api = vi.hoisted(() => ({
  listSessions: vi.fn(), runningSessions: vi.fn(), readChat: vi.fn(),
  fetchFinishedRuns: vi.fn(), clearHostFinishedRuns: vi.fn(),
}))
vi.mock('../api.ts', () => api)
vi.mock('../data/usage.ts', () => api)
const done = () => [{ sessionId: 'done', title: '完成条目', status: 'done', finishedAt: Date.now() }]
const draw = async () => {
  await act(async () => { render(<TasksView onBack={vi.fn()} onOpen={vi.fn()} />) })
}
const tick = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(5000) }) }

describe('任务分区及轮询', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    api.listSessions.mockResolvedValue({ items: [], hasMore: false })
    api.runningSessions.mockResolvedValue({ sessionIds: [] })
    api.readChat.mockResolvedValue({ rows: [] })
    api.fetchFinishedRuns.mockResolvedValue([])
    api.clearHostFinishedRuns.mockResolvedValue(undefined)
  })
  it('按状态筛选时不暴露其他分组的清除操作，轮询后保留筛选', async () => {
    api.fetchFinishedRuns.mockResolvedValue(done())
    const attention = new Map([['q', '待回答']])
    await act(async () => { render(<TasksView attention={attention} onOpen={vi.fn()} onBack={vi.fn()} />) })
    fireEvent.click(screen.getByRole('button', { name: /^待处理/ }))
    expect(screen.getByText('待回答')).toBeTruthy()
    expect(screen.queryByText('完成条目')).toBeNull()
    expect(screen.queryByText('清除已完成')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^进行中/ }))
    await tick()
    expect(screen.getByRole('button', { name: /^进行中/ }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('暂无进行中的任务')).toBeTruthy()
    fireEvent.click(screen.getByText('全部'))
    expect(screen.getByText('完成条目')).toBeTruthy()
    expect(api.clearHostFinishedRuns).not.toHaveBeenCalled()
  })

  it('待处理覆盖重复的完成记录，未运行的提问可以直接打开', async () => {
    api.fetchFinishedRuns.mockResolvedValue(done())
    const onOpen = vi.fn()
    const attention = new Map([['done', '待回答'], ['other', '待核实']])
    await act(async () => { render(<TasksView attention={attention} onOpen={onOpen} onBack={vi.fn()} />) })
    expect(screen.getByText('待处理 2')).toBeTruthy()
    expect(screen.queryByText('刚完成 1')).toBeNull()
    fireEvent.click(screen.getByText('待回答'))
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'done', running: false }))
  })
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks() })

  it('两路都失败时不显示空任务，恢复后才显示', async () => {
    api.runningSessions.mockRejectedValueOnce(new Error('offline'))
    api.fetchFinishedRuns.mockRejectedValueOnce(new Error('offline'))
    await draw()
    expect(screen.queryByText('现在没有在跑的任务')).toBeNull()
    expect(screen.getByText(/读取任务失败/)).toBeTruthy()
    await tick()
    expect(screen.getByText('现在没有在跑的任务')).toBeTruthy()
    expect(screen.queryByText(/读取任务失败/)).toBeNull()
  })

  it('某路暂时失败保留上次结果，其他分区仍可刷新，同一任务不重复出现', async () => {
    api.fetchFinishedRuns.mockResolvedValueOnce(done()).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(done())
    await draw()
    expect(screen.getByText('完成条目')).toBeTruthy()
    api.runningSessions.mockResolvedValueOnce({ sessionIds: ['work'] }).mockResolvedValue({ sessionIds: ['done'] })
    await tick()
    expect(screen.getByText('完成条目')).toBeTruthy()
    expect(screen.getByText(/进行中 1/)).toBeTruthy()
    expect(screen.getByText(/读取任务失败/)).toBeTruthy()
    await tick()
    expect(screen.queryByText('完成条目')).toBeNull()
    expect(screen.getByText(/进行中 1/)).toBeTruthy()
  })

  it('清空后慢回包不能重新插入旧条目', async () => {
    let finish!: (value: ReturnType<typeof done>) => void
    const promise = new Promise<ReturnType<typeof done>>(resolve => { finish = resolve })
    api.fetchFinishedRuns.mockResolvedValueOnce(done()).mockReturnValueOnce(promise)
    await draw()
    await tick()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /清除已完成/ })) })
    expect(screen.queryByText('完成条目')).toBeNull()
    await act(async () => { finish(done()) })
    expect(screen.queryByText('完成条目')).toBeNull()
  })
})
