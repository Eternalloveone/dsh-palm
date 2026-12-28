// @vitest-environment jsdom
/**
 * 搜索独立页（P6 ② 屏）的行为：输入过滤、空结果空态、点结果跳会话。
 * 数据源用注入的假函数，不碰 api.ts / mux.ts。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SearchView, snippetText, type SearchHit, type SearchPage } from './SearchView.tsx'
import { formatFullTime } from '../shared/time.ts'

it('搜索表格摘要保留正文竖线，普通内容保持原样', () => {
  expect(snippetText('| 名称 | 内容 | | --- | --- | | 缓存\\|历史 | 完成 |')).toBe('名称 · 内容 · 缓存|历史 · 完成')
  expect(snippetText('a | b')).toBe('a | b')
})

// 标题中的命中词由 mark 包裹，仍须在同一标题中完整出现。
const titleMatching = (title: string) => (_: string, el: Element | null) =>
  el?.classList.contains('palm-spec-row-text') === true && el.textContent === title

const hitA: SearchHit = {
  kind: 'message',
  sessionId: 's-1',
  title: '发布计划',
  snippet: '下周的发布计划先发灰度，再全量。',
  seq: 12,
  messageId: 'm-12',
  workspaceTitle: '手机端',
  updatedAt: 1_700_000_000_000,
}

const hitB: SearchHit = {
  kind: 'title',
  sessionId: 's-2',
  title: '发布日志',
  seq: 3,
}

const page = (items: readonly SearchHit[], partial = false): SearchPage => ({ items, partial })

/** 按关键词返回预置结果的检索替身。 */
function fakeSearch(table: Record<string, readonly SearchHit[]>): (term: string, signal?: AbortSignal) => Promise<SearchPage> {
  return async (term: string) => page(table[term.trim()] ?? [])
}

function type(value: string): void {
  fireEvent.change(screen.getByLabelText('搜索会话和消息'), { target: { value } })
}

afterEach(() => { cleanup() })

describe('搜索独立页（P6 ② 屏）', () => {
  it('进页面自动聚焦，并给出「输入即搜」的空态解释', () => {
    render(<SearchView search={fakeSearch({})} onBack={() => {}} onPick={() => {}} />)
    expect(document.activeElement).toBe(screen.getByLabelText('搜索会话和消息'))
    expect(screen.getByText('搜索会话和消息')).toBeDefined()
    expect(screen.getByText(/输入关键词/)).toBeDefined()
  })

  it('输入关键词只显示该词的命中（换词即换结果）', async () => {
    const search = vi.fn(fakeSearch({ 发布: [hitA, hitB], 日志: [hitB] }))
    render(<SearchView search={search} onBack={() => {}} onPick={() => {}} />)

    type('发布')
    await waitFor(() => expect(screen.getByText(titleMatching('发布计划'))).toBeDefined())
    expect(screen.getByText(titleMatching('发布日志'))).toBeDefined()
    expect(screen.getByText(titleMatching('发布计划')).querySelector('mark')?.textContent).toBe('发布')
    expect(search).toHaveBeenLastCalledWith('发布', expect.anything())

    type('日志')
    await waitFor(() => {
      expect(screen.queryByText(titleMatching('发布计划'))).toBeNull()
      expect(screen.getByText(titleMatching('发布日志'))).toBeDefined()
    })
    expect(search).toHaveBeenLastCalledWith('日志', expect.anything())
  })

  it('没有命中时是空态（带搜索图标），不是一块空白', async () => {
    render(<SearchView search={fakeSearch({})} onBack={() => {}} onPick={() => {}} />)
    type('不存在')
    await waitFor(() => expect(screen.getByText('没有找到「不存在」')).toBeDefined())
    expect(screen.getByText(/换个关键词/)).toBeDefined()
    expect(document.querySelector('.empty-state-icon svg')).not.toBeNull()
  })

  it('点一条结果把命中和关键词交给调用方（跳会话）', async () => {
    const onPick = vi.fn()
    render(<SearchView search={fakeSearch({ 发布: [hitA] })} onBack={() => {}} onPick={onPick} />)
    type('发布')
    await waitFor(() => expect(screen.getByText(titleMatching('发布计划'))).toBeDefined())
    screen.getByText(titleMatching('发布计划')).closest('button')!.click()
    expect(onPick).toHaveBeenCalledTimes(1)
    const [picked, term] = onPick.mock.calls[0] as [SearchHit, string]
    expect(picked.sessionId).toBe('s-1')
    expect(picked.seq).toBe(12)
    expect(term).toBe('发布')
  })

  it('标题命中没有正文片段时不编造片段，只显示标题', async () => {
    render(<SearchView search={fakeSearch({ 日志: [hitB] })} onBack={() => {}} onPick={() => {}} />)
    type('日志')
    await waitFor(() => expect(screen.getByText(titleMatching('发布日志'))).toBeDefined())
    expect(document.querySelectorAll('.palm-spec-row-sub')).toHaveLength(0)
    expect(screen.getByText(/标题命中/)).toBeDefined()
  })

  it('拿得到会话时间才显示时间', async () => {
    render(<SearchView search={fakeSearch({ 发布: [hitA] })} onBack={() => {}} onPick={() => {}} />)
    type('发布')
    await waitFor(() => expect(screen.getByText(formatFullTime(1_700_000_000_000))).toBeDefined())
    expect(document.querySelectorAll('.palm-spec-row-value')).toHaveLength(1)
  })

  it('返回按钮交给调用方（弹栈回会话列表）', () => {
    const onBack = vi.fn()
    render(<SearchView search={fakeSearch({})} onBack={onBack} onPick={() => {}} />)
    screen.getByRole('button', { name: '返回' }).click()
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('检索失败时错误留住，点「重新搜索」能再来一次', async () => {
    let calls = 0
    const search = vi.fn(async (): Promise<SearchPage> => {
      calls += 1
      if (calls === 1) throw new Error('宿主暂时连不上')
      return page([hitA])
    })
    render(<SearchView search={search} onBack={() => {}} onPick={() => {}} />)
    type('发布')
    await waitFor(() => expect(screen.getByText('宿主暂时连不上')).toBeDefined())
    screen.getByRole('button', { name: '重新搜索' }).click()
    await waitFor(() => expect(screen.getByText(titleMatching('发布计划'))).toBeDefined())
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('继续搜索去重，用带有消息坐标的结果升级会话级命中', async () => {
    const onPick = vi.fn()
    const search = vi.fn(async (_term: string, _signal?: AbortSignal, cursor?: string): Promise<SearchPage> =>
      cursor === 'next' ? page([hitA, hitB]) : { items: [{ sessionId: 's-1', kind: 'message', title: '旧标题' }], cursor: 'next', hasMore: true, partial: true })
    render(<SearchView search={search} onBack={() => {}} onPick={onPick} initialTerm="发布" />)
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }))
    await screen.findByText(titleMatching('发布日志'))
    expect(screen.queryByText('旧标题')).toBeNull()
    expect(screen.queryByText('加载更多')).toBeNull()
    expect(screen.getByText('找到 2 个会话')).toBeDefined()
    fireEvent.click(screen.getByText(titleMatching('发布计划')))
    expect(onPick).toHaveBeenCalledWith(hitA, '发布')
  })

  it('未覆盖的空页可续查，切词后取消续页，晚到的数据不污染新结果', async () => {
    let pending!: (result: SearchPage) => void
    let incoming: AbortSignal | undefined
    const search = vi.fn(async (term: string, signal?: AbortSignal, cursor?: string): Promise<SearchPage> => {
      if (term === '日志') return page([hitB])
      if (cursor === undefined) return { items: [], partial: true, hasMore: true, cursor: 'more' }
      incoming = signal
      return new Promise(resolve => { pending = resolve })
    })
    render(<SearchView search={search} onBack={() => {}} onPick={() => {}} initialTerm="发布" />)
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }))
    expect(screen.queryByText(/没有找到/)).toBeNull()
    type('日志')
    await screen.findByText(titleMatching('发布日志'))
    expect(incoming?.aborted).toBe(true)
    pending(page([hitA]))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.queryByText(titleMatching('发布计划'))).toBeNull()
  })

  it('宿主只给分词高亮，续页报错后保留原行且可重试', async () => {
    const search = vi.fn()
      .mockResolvedValueOnce({ items: [{ ...hitA, snippet: '周一发布', ranges: [[0, 1], [2, 4]] }], cursor: 'p', hasMore: true })
      .mockRejectedValueOnce(new Error('断线'))
      .mockResolvedValueOnce({ items: [hitB] })
    render(<SearchView search={search} onBack={() => {}} onPick={() => {}} initialTerm="周 发布" />)
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }))
    expect(await screen.findByText('断线')).toBeDefined()
    expect([...document.querySelectorAll('mark')].map(node => node.textContent)).toEqual(['周', '发布'])
    fireEvent.click(screen.getByRole('button', { name: '重试本页' }))
    await screen.findByText(titleMatching('发布日志'))
    expect(screen.getByText(titleMatching('发布计划'))).toBeDefined()
    expect(screen.queryByText('断线')).toBeNull()
    expect(search.mock.calls[1]?.[2]).toEqual(search.mock.calls[2]?.[2])
  })

  it('中文输入法组词期间不发请求，选完词才搜', async () => {
    const search = vi.fn(fakeSearch({ 发布: [hitA] }))
    render(<SearchView search={search} onBack={() => {}} onPick={() => {}} />)
    const input = screen.getByLabelText('搜索会话和消息')
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'fabu' } })
    await new Promise(resolve => setTimeout(resolve, 260))
    expect(search).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input, { target: { value: '发布' } })
    await waitFor(() => expect(search).toHaveBeenCalledWith('发布', expect.anything()))
  })
})

it('恢复上次命中后可主动刷新，清除关键词后不再恢复旧结果', async () => {
  const resume = { current: { term: '发布', selected: 0, page: page([hitA]) } }
  const search = vi.fn(fakeSearch({ 发布: [hitB] }))
  render(<SearchView resume={resume} search={search} onPick={vi.fn()} onBack={vi.fn()} />)
  expect(await screen.findByText(titleMatching('发布计划'))).toBeTruthy()
  expect(search).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('刷新上次搜索'))
  expect(await screen.findByText(titleMatching('发布日志'))).toBeTruthy()
  type('')
  expect(resume.current).toBeUndefined()
})
