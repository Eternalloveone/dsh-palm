/** Search across sessions. Keep source coordinates intact for navigation. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { searchLayout } from '../layouts/screens.ts'
import { SlotLayout } from '../ui/slot-layout.tsx'
import { EmptyState } from '../ui/empty-state.tsx'
import { ErrorNote } from '../ui/error-note.tsx'
import { Button, IconButton } from '../ui/primitives.tsx'
import { Highlight, SpecGroup, SpecGroupHead, SpecRow, SpecSearch } from './screen-spec.tsx'
import { SearchIcon } from '../components/icons.tsx'
import { errorText } from '../shared/error-text.ts'
import { formatFullTime } from '../shared/time.ts'

/** 一条可展示的命中：字段与宿主 `mobile.search` / `mobile.searchAll` 对齐。 */
export interface SearchHit {
  kind: 'title' | 'message'
  sessionId: string
  /** 会话标题（宿主能解析时给；拿不到时退回会话列表缓存）。 */
  title?: string
  /** 命中处的正文片段；标题命中可能为空 —— 空就不渲染这一行。 */
  snippet?: string
  ranges?: [number, number][]
  /** 命中的消息 seq：点进去直接滚到那一条。 */
  seq?: number
  messageId?: string
  partId?: string
  /** 结构坐标（图谱寻址）：第几轮 / 第几步 —— 进会话按它查表落点。 */
  turn?: number
  step?: number
  /** 命中会话所属工作区（结果行上标注来源）。 */
  workspaceId?: string
  workspaceTitle?: string
  /** 这个会话一共命中多少条正文（宿主索引路径才有）。 */
  hits?: number
  /** 会话最近更新时间：App 从本地会话列表缓存补，拿不到就不显示时间。 */
  updatedAt?: number
}

/** 一次检索的返回。`partial` 表示只扫了最近一段，更早的会话可能没覆盖。 */
export interface SearchPage {
  items: readonly SearchHit[]
  hasMore?: boolean
  partial?: boolean
  cursor?: string | number
  available?: boolean
  progress?: string
}

export interface SearchViewProps {
  /**
   * 宿主检索（App 注入）：关键词 → 命中。
   * 给了 signal 时调用方应中断上一次请求，避免旧结果覆盖新词。
   */
  search(term: string, signal?: AbortSignal, cursor?: string | number): Promise<SearchPage>
  onBack(): void
  /** 点一条结果：交给 App 打开会话并定位到命中的那条消息。 */
  onPick(hit: SearchHit, term: string): void
  /** 进入页面时带上的关键词（从别处带着词进来时）。 */
  initialTerm?: string
  resume?: { current: { term: string; selected: number; page: SearchPage } | undefined }
}

/** 输入后等这么久再发请求：吃掉连续键入，又不至于让用户觉得没反应。 */
export const SEARCH_DEBOUNCE_MS = 150

type SearchStatus = 'idle' | 'typing' | 'searching' | 'ready' | 'error'

/** 后续页可以把前面的标题或摘要升级为可定位的消息，保留阅读顺序。 */
function mergeHits(current: readonly SearchHit[], next: readonly SearchHit[]) {
  const rank = (hit: SearchHit) => hit.seq !== undefined ? 2 : hit.kind === 'message' ? 1 : 0
  const byId = new Map(current.map(hit => [hit.sessionId, hit]))
  for (const hit of next) {
    const old = byId.get(hit.sessionId)
    if (!old || rank(hit) > rank(old)) byId.set(hit.sessionId, hit)
  }
  return [...byId.values()]
}
/** Only transform table previews. Highlight offsets belong to the original string. */
export function snippetText(text: string) {
  if (!/\|\s*:?-{3,}:?\s*\|/.test(text)) return text
  return text.replace(/(?<!\\)\|(?:\s*:?-{3,}:?\s*\|)+/g, ' · ')
    .replace(/(?<!\\)\|/g, ' · ').replace(/\\\|/g, '|')
    .replace(/(?:\s*·\s*)+/g, ' · ').replace(/^\s*·|·\s*$/g, '').trim()
}
export function SearchView({ search, onBack, onPick, resume, initialTerm = resume?.current?.term ?? '' }: SearchViewProps) {
  const body = useRef<HTMLDivElement>(null)
  const restored = useRef(resume?.current)
  const [term, setTerm] = useState(initialTerm)
  /** 中文输入法组词中：拼音字母不能当关键词打到宿主。 */
  const [composing, setComposing] = useState(false)
  const [status, setStatus] = useState<SearchStatus>('idle')
  const [result, setResult] = useState<SearchPage>({ items: [] })
  const [loadingMore, setLoadingMore] = useState(false)
  const active = useRef<AbortController | null>(null)
  const { items: hits, partial, cursor, available, progress } = result
  const [errorMessage, setErrorMessage] = useState('')
  /** 重试信号：自增即重跑同一关键词。 */
  const [retryTick, setRetryTick] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  // 进页面就聚焦：搜索页的全部意义就是让人立刻打字。
  useEffect(() => {
    if (!restored.current) inputRef.current?.focus()
  }, [])

  useEffect(() => {
    const query = term.trim()
    setResult({ items: [] })
    setLoadingMore(false)
    setErrorMessage('')
    if (query === '') { if (resume) resume.current = undefined; setStatus('idle'); return }
    setStatus('typing')
    if (composing) return
    const controller = new AbortController()
    active.current = controller
    if (restored.current?.term === query && !retryTick) {
      const { selected, page } = restored.current
      setResult(page)
      setStatus('ready')
      const timer = requestAnimationFrame(() => {
        // Restore the selected row, including keyboard focus, even if a font or viewport changed.
        body.current?.querySelectorAll<HTMLElement>('.palm-spec-row')[selected]?.focus()
        restored.current = undefined
      })
      return () => { cancelAnimationFrame(timer); controller.abort() }
    }
    restored.current = undefined
    if (resume) resume.current = undefined
    const timer = setTimeout(() => {
      setStatus('searching')
      void search(query, controller.signal).then(
        (page) => {
          if (controller.signal.aborted) return
          setResult({ ...page, items: mergeHits([], page.items) })
          setStatus('ready')
        },
        (reason: unknown) => {
          if (controller.signal.aborted) return
          setErrorMessage(errorText(reason))
          setStatus('error')
        },
      )
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      active.current = null
      clearTimeout(timer)
      controller.abort()
    }
  }, [term, composing, search, retryTick])

  const clear = useCallback((): void => {
    setTerm('')
    inputRef.current?.focus()
  }, [])

  const query = term.trim()
  const showIdle = status === 'idle'
  const showWaiting = status === 'typing' || status === 'searching'
  const showEmpty = status === 'ready' && hits.length === 0 && !partial && cursor === undefined
  const showList = status === 'ready' && hits.length > 0
  const loadMore = async () => {
    const controller = active.current
    if (loadingMore || !controller || cursor === undefined) return
    setLoadingMore(true)
    setErrorMessage('')
    try {
      const next = await search(query, controller.signal, cursor)
      if (!controller.signal.aborted) setResult({ ...next, items: mergeHits(hits, next.items) })
    } catch (error) {
      if (!controller.signal.aborted) setErrorMessage(errorText(error))
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false)
    }
  }

  return (
    <SlotLayout
      spec={searchLayout}
      className="palm-spec-page search-page"
      slots={{
        input: (
          <>
            <header className="mobile-header">
              <div className="mobile-headerSlot">
                <IconButton label="返回" className="mobile-back" onClick={() => { if (resume) resume.current = undefined; onBack() }}>‹</IconButton>
              </div>
              <h1 className="mobile-title">搜索</h1>
              <div className="mobile-headerSlot mobile-headerSlot-right" />
            </header>
            <SpecSearch
              value={term}
              onChange={setTerm}
              placeholder="搜索会话和消息"
              label="搜索会话和消息"
              inputRef={inputRef}
              onClear={clear}
              onCompositionStart={() => { setComposing(true) }}
              onCompositionEnd={(value) => { setComposing(false); setTerm(value) }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && term !== '') {
                  event.preventDefault()
                  clear()
                }
              }}
            />
          </>
        ),
        results: (
          <div className="palm-spec-body" ref={body}>
            {status === 'error' ? (
              <ErrorNote
                message={errorMessage}
                retryLabel="重新搜索"
                onRetry={() => { setRetryTick(tick => tick + 1) }}
              />
            ) : null}

            {showIdle ? (
              <EmptyState
                icon={<SearchIcon />}
                title="搜索会话和消息"
                hint="输入关键词，会话标题和消息正文会一起找。"
              />
            ) : null}

            {showWaiting ? (
              <p className="palm-spec-foot" role="status">正在搜索…</p>
            ) : null}

            {showEmpty ? (
              <EmptyState
                icon={<SearchIcon />}
                title={`没有找到「${query}」`}
                hint="换个关键词试试，或者只输入两个字。"
              />
            ) : null}

            {showList && resume?.current && (
              <Button className="palm-action-secondary" onClick={() => setRetryTick(n => n + 1)}>刷新上次搜索</Button>
            )}
            {status === 'ready' && partial ? (
              <p className="palm-spec-foot" role="status">
                {available === false ? '宿主搜索暂不可用，仅显示本地索引结果。'
                  : progress ? '宿主索引正在更新，结果可能不完整。' : '部分会话尚未覆盖，结果可能不完整。'}
              </p>
            ) : null}
            {showList ? (
              <>
                <SpecGroupHead
                  title={`找到 ${hits.length} 个会话`}
                  note={cursor !== undefined ? '还有更多' : undefined}
                />
                <SpecGroup>
                  {hits.map((hit, index) => {
                    const title = hit.title !== undefined && hit.title !== '' ? hit.title : '未命名会话'
                    const snippet = snippetText(hit.snippet ?? '')
                    const time = hit.updatedAt !== undefined && Number.isFinite(hit.updatedAt)
                      ? formatFullTime(hit.updatedAt)
                      : undefined
                    const source = hit.workspaceTitle !== undefined && hit.workspaceTitle !== ''
                      ? hit.workspaceTitle
                      : undefined
                    const meta = [
                      hit.kind === 'message' ? '正文命中' : '标题命中',
                      ...(source === undefined ? [] : [source]),
                      ...(hit.hits !== undefined && hit.hits > 1 ? [`另有 ${hit.hits - 1} 条`] : []),
                    ].join(' · ')
                    return (
                      <SpecRow
                        key={hit.sessionId}
                        lines={2}
                        title={<Highlight text={title} term={query} />}
                        sub={snippet === '' || (hit.kind === 'title' && snippet === title) ? undefined
                          : <Highlight text={snippet} term={query} {...(snippet === hit.snippet && hit.ranges && { ranges: hit.ranges })} />}
                        meta={meta}
                        value={<><span>{time}</span><span className="search-open" aria-hidden>打开会话 ›</span></>}
                        onClick={() => {
                          if (resume) resume.current = { term: query, selected: index, page: result }
                          onPick(hit, query)
                        }}
                      />
                    )
                  })}
                </SpecGroup>
              </>
            ) : null}
            {status === 'ready' && errorMessage ? (
              <ErrorNote message={errorMessage} retryLabel="重新搜索" onRetry={() => setRetryTick(n => n + 1)} />
            ) : null}
            {status === 'ready' && cursor !== undefined ? (
              <Button className="palm-action-secondary" disabled={loadingMore} onClick={() => { void loadMore() }}>
                {loadingMore ? '正在加载…' : errorMessage ? '重试本页' : '加载更多'}
              </Button>
            ) : null}
          </div>
        ),
      }}
    />
  )
}
