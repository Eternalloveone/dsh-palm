/** 按会话合并待处理、进行中和刚完成，保留工作区以便准确跳转。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HostFinishedRun } from '../mobile-types.ts'
import { displaySessionTitle, cwdTail, toSessionView, type SessionView } from '../shared/session-view.ts'
import { loadSessionMetaFromLog, loadSessionMetaIndex, loadTaskFeed, type SessionMeta } from '../session/task-feed.ts'
import { clearHostFinishedRuns, fetchFinishedRuns } from '../data/usage.ts'
import { finishedRuns } from '../session/recent-finished.ts'
import { errorText } from '../shared/error-text.ts'
import { settingsLayout } from '../layouts/screens.ts'
import { SlotLayout } from '../ui/slot-layout.tsx'
import { Button, IconButton } from '../ui/primitives.tsx'
import { EmptyState } from '../ui/empty-state.tsx'
import { RowsIcon } from '../components/icons.tsx'

/** 进行中轮询间隔：足够看到「开跑 / 跑完」，又不至于一直打宿主。 */
const POLL_MS = 5_000
/** 「刚完成」保留的窗口：一天。再早的属于历史，去抽屉里翻。 */
const FRESH_MS = 86_400_000

/**
 * 没有标题的会话（宿主没给 title，或者那条记录本来就没存）：用 id 的尾巴顶上。
 *
 * @param sessionId - 会话 id
 * @returns 8 个字符以内的短标识
 */
function shortId(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8)
}

export interface TasksViewProps {
  attention?: ReadonlyMap<string, string>
  /** 返回上一页。 */
  onBack(): void
  /** 点某一行：回到那个会话。 */
  onOpen(session: SessionView): void
}

/** 一条任务的完整样子（进行中与刚完成共用一个渲染）。 */
interface TaskRow {
  sessionId: string
  title: string
  /** 一句话状态：`运行中` / `完成 · 1 分 30 秒` / `出错 · 40 秒`。 */
  status: string
  /**
   * 会话所属工作目录的名字（`dsh-palm` / `Beta`）。
   *
   * 任务页把所有工作区在跑的会话聚在一屏，没有这一格就分不清"这是哪个项目的活"
   * —— 两个陌生标题挨着排，用户点进去之前完全不知道要去哪儿。
   */
  where?: string
  running: boolean
}

/**
 * 毫秒 → 「1 分 30 秒」；不足 1 秒写「不到 1 秒」。
 *
 * @param ms - 耗时（毫秒）
 * @returns 短文本
 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 1) return '不到 1 秒'
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes === 0) return `${seconds} 秒`
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`
}

/**
 * 结束结果翻成中文。
 *
 * @param status - 宿主给的 done / error / stopped
 * @returns 一个词
 */
function statusWord(status: HostFinishedRun['status']): string {
  if (status === 'error') return '出错'
  if (status === 'stopped') return '中止'
  return '完成'
}

/**
 * 渲染任务页。
 *
 * @param props - 返回 / 打开会话 / 新建
 * @returns 页面
 */
export function TasksView(props: TasksViewProps) {
  const [filter, setFilter] = useState<'全部' | '待处理' | '进行中' | '刚完成'>('全部')
  const [running, setRunning] = useState<SessionView[]>([])
  const [completed, setDone] = useState<HostFinishedRun[]>([])
  const { attention } = props
  const inProgress = new Set([...running.map(row => row.sessionId), ...attention?.keys() ?? []])
  const listed = useRef(new Map<string, SessionView>())
  const done = completed.filter(row => !inProgress.has(row.sessionId))
  const revision = useRef(0)
  const clearing = useRef(false)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  /**
   * 会话 id → 工作目录。
   *
   * 进行中的行自带 cwd；「刚完成」只有 id（收工账本不带 cwd），得回查 session.list。
   * 用 ref 而不是 state：查过一次就该一直复用，轮询时不必再翻页，也不需要额外一次重渲染。
   */
  const cwdCache = useRef(new Map<string, string>())
  /** 会话 id → 真标题（session.list 的 projections.title）；账本标题为空时兜底。 */
  const titleCache = useRef(new Map<string, string>())
  /** 已经用 readChat 查过日志投影的会话（归档/已删除的 id 不再每 5s 重查一次）。 */
  const logMetaTried = useRef(new Set<string>())

  /** 拉一次：在跑的 id + 刚完成的记录 + 会话标题。 */
  const load = useCallback(async (): Promise<void> => {
    if (clearing.current) return
    const current = ++revision.current
    try {
      const [feed, ledger] = await Promise.all([loadTaskFeed(), fetchFinishedRuns().catch(() => undefined)])
      if (revision.current !== current) return
      const page = feed.sessions ?? { items: [] }
      const finished = ledger ?? []
      // 宿主的 `session.list` 回分页对象（items 是 SessionSummary），标题藏在 projections 里：
      // 用 toSessionView 统一转成前端那套（标题优先 projections.title，没有就「新会话」）。
      const sessionRows: SessionView[] = Array.isArray(page)
        ? page
        : (page.items ?? []).map(item => toSessionView(item as Parameters<typeof toSessionView>[0]))
      const byId = new Map(sessionRows.map(session => [session.sessionId, session]))
      if (feed.sessions) listed.current = byId
      const liveIds = feed.running?.sessionIds
      // 首页带 cwd / 标题的行直接进缓存；账本里那些不在首页的 id 补一次翻页索引（只补缺的）。
      for (const session of sessionRows) {
        if (session.cwd !== undefined && session.cwd !== '') cwdCache.current.set(session.sessionId, session.cwd)
      }
      const rawItems = Array.isArray(page) ? [] : (page.items ?? [])
      for (const item of rawItems) {
        const title = item.projections?.values?.title
        if (typeof title === 'string' && title.trim() !== '') titleCache.current.set(String(item.sessionId), title)
      }
      const missing = finished
        .map(run => String(run.sessionId))
        .filter(id => !cwdCache.current.has(id) || !titleCache.current.has(id))
      if (missing.length > 0) {
        const extra = await loadSessionMetaIndex(missing).catch(() => new Map<string, SessionMeta>())
        if (revision.current !== current) return
        for (const [id, meta] of extra) {
          if (meta.cwd !== undefined) cwdCache.current.set(id, meta.cwd)
          if (meta.title !== undefined) titleCache.current.set(id, meta.title)
        }
      }
      // `session.list` 有意隐藏已归档会话 → 上面查不到。日志还在的话仍能读到
      // projections.title / workingDirectory（只取 1 行）；否则「刚完成」只能落到短号。
      const stillMissing = finished
        .map(run => String(run.sessionId))
        .filter(id => !titleCache.current.has(id) || !cwdCache.current.has(id))
        .filter(id => !logMetaTried.current.has(id))
      if (stillMissing.length > 0) {
        const fromLog = await loadSessionMetaFromLog(stillMissing).catch(() => new Map<string, SessionMeta>())
        if (revision.current !== current) return
        for (const id of stillMissing) logMetaTried.current.add(id)
        for (const [id, meta] of fromLog) {
          if (meta.cwd !== undefined) cwdCache.current.set(id, meta.cwd)
          if (meta.title !== undefined) titleCache.current.set(id, meta.title)
        }
      }
      if (liveIds) setRunning(previous => {
        const known = new Map(previous.map(session => [session.sessionId, session]))
        return liveIds.map(id => byId.get(id) ?? known.get(id) ?? {
          sessionId: id, title: '新会话', updatedAt: 0, running: true, blank: false,
        })
      })
      if (ledger) setDone(ledger
        .filter(run => Number.isFinite(run.finishedAt) && Date.now() - run.finishedAt < FRESH_MS)
        .sort((a, b) => b.finishedAt - a.finishedAt))
      const missingParts = [!liveIds && '进行中', !ledger && '刚完成', !feed.sessions && '会话标题'].filter(Boolean)
      setError(missingParts.length ? missingParts.join('、') + '暂不可用，稍后自动重试' : undefined)
    } catch (reason) {
      if (revision.current === current) setError(errorText(reason))
    } finally {
      if (revision.current === current) setLoaded(true)
    }
  }, [])

  useEffect(() => {
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      try { await load() } finally { polling = false }
    }
    void poll()
    const timer = window.setInterval(() => { void poll() }, POLL_MS)
    return () => { ++revision.current; window.clearInterval(timer) }
  }, [load])

  /** 清空「刚完成」的记录（只清这张表，不动会话）。 */
  const clearDone = (): void => {
    if (clearing.current) return
    clearing.current = true
    ++revision.current
    setBusy(true)
    void clearHostFinishedRuns().then(
      () => { clearing.current = false; setDone([]); setBusy(false) },
      (reason: unknown) => { clearing.current = false; setBusy(false); setError(errorText(reason)) },
    )
  }

  /** 「刚完成」的标题兜底：账本标题 → session.list 真标题 → 本地收工标题 → 短 id。 */
  const localFinished = finishedRuns()
  const doneTitle = (run: HostFinishedRun): string => {
    const ledger = run.title.trim()
    if (ledger !== '') return ledger
    const listed = titleCache.current.get(String(run.sessionId))
    if (listed !== undefined && listed.trim() !== '') return listed
    const short = shortId(run.sessionId)
    const local = localFinished.find(item => item.sessionId === run.sessionId)?.title.trim()
    if (local !== undefined && local !== '' && local !== short && local !== `会话 ${short}`) return local
    return short
  }
  /** 进行中在前、刚完成按结束时间倒序。 */
  const rows: TaskRow[] = [
    ...running.map(session => ({ sessionId: session.sessionId, title: displaySessionTitle(session), status: '运行中', where: cwdTail(session.cwd), running: true })),
    ...done.map(run => ({
      sessionId: run.sessionId,
      title: doneTitle(run),
      status: `${statusWord(run.status)}${run.durationMs === undefined ? '' : ` · ${formatDuration(run.durationMs)}`}`,
      where: cwdTail(cwdCache.current.get(run.sessionId)),
      running: false,
    })),
  ]
  const openable = new Map<string, SessionView>()
  for (const session of running) openable.set(session.sessionId, session)
  for (const run of done) {
    const cwd = cwdCache.current.get(run.sessionId)
    openable.set(run.sessionId, {
      sessionId: run.sessionId,
      title: doneTitle(run),
      ...(cwd === undefined || cwd === '' ? {} : { cwd }),
      updatedAt: run.finishedAt,
      running: false,
      blank: false,
    })
  }
  const waiting: TaskRow[] = []
  for (const [sessionId, status] of attention ?? []) {
    const session = openable.get(sessionId) ?? listed.current.get(sessionId) ?? {
      sessionId, title: titleCache.current.get(sessionId) ?? '', updatedAt: 0, running: false, blank: false,
    }
    openable.set(sessionId, session)
    waiting.push({ sessionId, title: displaySessionTitle(session), status, where: cwdTail(session.cwd), running: session.running })
  }
  const groups = [
    { label: '待处理', items: waiting },
    { label: '进行中', items: rows.filter(row => row.running && !attention?.has(row.sessionId)) },
    { label: '刚完成', items: rows.filter(row => !row.running) },
  ] as const
  const visibleGroups = groups.filter(group => filter === '全部' || group.label === filter)
  const showHistory = done.length > 0 && (filter === '全部' || filter === '刚完成')
  const openRow = (sessionId: string): void => {
    const session = openable.get(sessionId)
    if (session !== undefined) props.onOpen(session)
  }

  return (
    <SlotLayout
      spec={settingsLayout}
      className="tasks-page"
      slots={{
        header: (
          <header className="mobile-header">
            <div className="mobile-headerSlot">
              <IconButton label="返回" className="mobile-back" onClick={props.onBack}>‹</IconButton>
            </div>
            <h1 className="mobile-title">任务中心</h1>
            <div className="mobile-headerSlot mobile-headerSlot-right" />
          </header>
        ),
        groups: (
          <div className="tasks-page-body">
            {!loaded && error === undefined ? (
              <p className="settings-note" aria-busy="true">
                <span className="settings-skeleton" aria-hidden />
                正在读任务…
              </p>
            ) : null}
            {error !== undefined ? <p className="settings-note">读取任务失败：{error}</p> : null}
            {loaded && (
              <div className="tasks-filters" role="group" aria-label="筛选任务">
                <Button aria-pressed={filter === '全部'} onClick={() => setFilter('全部')}>全部</Button>
                {groups.map(({ label, items }) => (
                  <Button key={label} aria-pressed={filter === label} onClick={() => setFilter(label)}>
                    {label}<span>{items.length}</span>
                  </Button>
                ))}
              </div>
            )}
            {loaded && error === undefined && filter !== '全部' && visibleGroups.every(group => !group.items.length) && (
              <p className="settings-note" role="status">暂无{filter}的任务</p>
            )}
            {loaded && error === undefined && filter === '全部' && rows.length === 0 && !waiting.length ? (
              <EmptyState
                icon={<RowsIcon />}
                title="现在没有在跑的任务"
                hint="发起一次对话后，正在跑和刚跑完的会话都会出现在这里。"
              />
            ) : null}
            {visibleGroups.map(({ label, items }) => items.length > 0 && (
              <section className="tasks-group" data-state={label === '待处理' ? 'waiting' : label === '进行中' ? 'live' : 'finished'} aria-label={label} key={label}>
                <h2 className="tasks-group-head">{label} {items.length}</h2>
                <ul className="tasks-list">
                  {items.map(row => (
                    <li key={row.sessionId}>
                      <Button
                        className="tasks-row"
                        data-session-id={row.sessionId}
                        onClick={() => { openRow(row.sessionId) }}
                      >
                        <span className="tasks-meta">{row.status}</span>
                        <span className="tasks-title">{row.title}</span>
                        {row.where === undefined ? null : <span className="tasks-where">{row.where}</span>}
                        <span className="tasks-chev" aria-hidden>{label === '待处理' ? '去处理' : '查看会话'} ›</span>
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {showHistory && <p className="settings-note">只清除完成记录，保留会话和消息。</p>}
            {showHistory ? (
              <div className="tasks-actions">
                {/* 只留「清除已完成」：任务页是**看**状态的地方，「新建会话」是抽屉第一行
                    那件蓝按钮的活（2026-11-11 用户问「为什么会有新建会话按钮」—— 确实多余）。 */}
                <Button
                  type="button"
                  className="tasks-clear"
                  disabled={busy}
                  onClick={clearDone}
                >{busy ? '清除中…' : '清除已完成'}</Button>
              </div>
            ) : null}
          </div>
        ),
      }}
    />
  )
}
