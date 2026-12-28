/** 任务页分区读取。不可用的分区保留上次快照，空数组表示宿主明确没有记录。 */
import { listSessions, readChat, runningSessions } from '../api.ts'

/** 任务页要的原料：一页会话 + 在跑的会话 id。 */
export interface TaskFeed {
  sessions: Awaited<ReturnType<typeof listSessions>> | undefined
  running: Awaited<ReturnType<typeof runningSessions>> | undefined
}

export async function loadTaskFeed(): Promise<TaskFeed> {
  const [sessions, running] = await Promise.all([
    listSessions().catch(() => undefined),
    runningSessions().catch(() => undefined),
  ])
  return {
    sessions: Array.isArray(sessions) || Array.isArray(sessions?.items) ? sessions : undefined,
    running: Array.isArray(running?.sessionIds) && running.sessionIds.every(id => typeof id === 'string' && id)
      ? { sessionIds: [...new Set(running.sessionIds)] } : undefined,
  }
}

/** 按 id 回查出来的一条会话元信息（有哪项填哪项）。 */
export interface SessionMeta {
  cwd?: string
  title?: string
}

/**
 * 按会话 id 补「工作目录 + 标题」索引（只补首页里没有的那些）。
 *
 * 「刚完成」的行来自宿主的收工账本：它只有 id / 耗时 / 结果 —— cwd 与标题都可能缺
 * （宿主记账时 roster 缓存不在就写空标题，见 mobile-api 的 titleForSession）。
 * 而工作区名与真标题都在 session.list 里，所以要按 id 回查。翻页上限 3 页 —— 任务页每 5 秒
 * 刷一次，翻页必须有界；调用方也会把已经查到的 id 缓存住，正常情况这里一次都不翻。
 *
 * @param ids - 要查 cwd / 标题的会话 id
 * @returns id → { cwd?, title? }（查不到的不会出现在 map 里）
 */
export async function loadSessionMetaIndex(ids: readonly string[]): Promise<Map<string, SessionMeta>> {
  const want = new Set(ids.map(id => String(id)))
  const found = new Map<string, SessionMeta>()
  let cursor: string | undefined
  for (let round = 0; round < 3 && want.size > 0; round += 1) {
    const page = await listSessions(cursor).catch(() => undefined)
    if (page === undefined) break
    for (const item of page.items ?? []) {
      const id = String(item.sessionId)
      if (!want.has(id)) continue
      const meta: SessionMeta = found.get(id) ?? {}
      if (typeof item.cwd === 'string' && item.cwd !== '') meta.cwd = item.cwd
      const title = item.projections?.values?.title
      if (typeof title === 'string' && title.trim() !== '') meta.title = title
      found.set(id, meta)
      if (meta.cwd !== undefined || meta.title !== undefined) want.delete(id)
    }
    if (page.hasMore !== true || page.nextCursor === undefined) break
    cursor = page.nextCursor
  }
  return found
}

/**
 * 归档会话的「标题 + 工作目录」回查。
 *
 * `session.list` 有意隐藏已归档会话（[{@link loadSessionMetaIndex}] 因此查不到它们），
 * 但「刚完成」账本还保留着这些会话 24 小时内的收工记录 → 标题回退到会话短号（如 `3a0b380f`）。
 * 归档会话的日志还在：`mobile.readChat` 仍可读，它的 projections 里同时有 title 与
 * workingDirectory。读 1 行只是顺带，首屏之外不额外占带宽。
 *
 * @param ids - 已归档/不在 session.list 里的会话 id
 * @returns id → { cwd?, title? }（读不到的不放进 map）
 */
export async function loadSessionMetaFromLog(ids: readonly string[]): Promise<Map<string, SessionMeta>> {
  const found = new Map<string, SessionMeta>()
  await Promise.all(ids.map(async (rawId) => {
    const id = String(rawId)
    try {
      const page = await readChat(id, undefined, 1)
      const values = (page as { projections?: { values?: Record<string, unknown> } }).projections?.values
      if (values === undefined) return
      const meta: SessionMeta = {}
      if (typeof values.title === 'string' && values.title.trim() !== '') meta.title = values.title
      if (typeof values.workingDirectory === 'string' && values.workingDirectory !== '') meta.cwd = values.workingDirectory
      if (meta.title !== undefined || meta.cwd !== undefined) found.set(id, meta)
    } catch {
      // 会话日志已被删除/读不了：这一行退回短号，不打断其他已完成的标题。
    }
  }))
  return found
}
