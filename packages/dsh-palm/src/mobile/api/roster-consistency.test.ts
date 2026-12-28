import { beforeEach, describe, expect, it } from 'vitest'
import type { ApiProxy } from '../../api-proxy-types.ts'
import { markRosterRefreshed, recordArchivedIds, rosterTtlCache, setRosterOwnedCache, setRosterTtlCache } from '../../host/session-roster.ts'
import { processState } from './process-state.ts'
import { ordinarySearchSnapshot } from './search-snapshot.ts'
import { sessionPrompt, sessionRename } from './session-handlers.ts'
import { sessionList } from './session-list-handler.ts'
import { workspaceList } from './workspace-list.ts'
import { agentPresetList } from './roster-handlers.ts'

const row = (title: string) => ({ sessionId: 'a', updatedAt: 1, projections: { values: { title } } })
const ws = { workspaceId: 'w', sessionIds: ['a'] }
const ok = (value: unknown) => ({ result: { ok: true, value } })
const context = (apiProxy: ApiProxy) => ({ apiProxy, rpcId: 'r', request: {} })
function host(list: () => Promise<unknown>, workspaces = async (): Promise<unknown> => ok({ items: [ws] })): ApiProxy {
  return { sessions: { list }, workspace: { list: workspaces } } as unknown as ApiProxy
}
async function titles(apiProxy: ApiProxy, workspaceId?: string): Promise<string[]> {
  const frame = await sessionList({ ...context(apiProxy), payload: { workspaceId } }) as {
    result: { ok: boolean; value: { items: ReturnType<typeof row>[] } }
  }
  expect(frame.result.ok).toBe(true)
  return frame.result.value.items.map(item => item.projections.values.title)
}
function prime(apiProxy: ApiProxy, title: string, at = Date.now(), blank = false): void {
  setRosterTtlCache({ at, proxy: apiProxy, rawItems: [{ ...row(title), blank }], archivedIds: new Set() })
  setRosterOwnedCache(new Map([['w', new Set(['a'])]]))
}
function reset(): void {
  setRosterTtlCache(undefined)
  setRosterOwnedCache(undefined)
  processState.sessionRosterInFlight = undefined
  processState.workspaceListTtlCache = undefined
  processState.ordinarySearchSnapshotCache = undefined
  processState.ordinarySearchSnapshotRefresh = undefined
}
beforeEach(() => {
  reset()
  recordArchivedIds([], 0)
  markRosterRefreshed(0)
})

describe('花名册与工作区、搜索快照的一致性', () => {
  it('预设临时失败不写入成功缓存，立即重试可恢复', async () => {
    let count = 0
    const apiProxy = { agentPresets: { list: async () =>
      ++count === 1 ? { result: { ok: false, error: { code: 'busy' } } } : ok({ presets: [] }) } } as unknown as ApiProxy
    expect(await agentPresetList(context(apiProxy))).toMatchObject({ result: { ok: false } })
    expect(await agentPresetList(context(apiProxy))).toMatchObject({ result: { ok: true } })
    expect(count).toBe(2)
  })
  it('更新时间不变也必须显示新的标题投影', async () => {
    const proxy = host(async () => ok({ items: [] }))
    prime(proxy, '原名')
    expect(await titles(proxy)).toEqual(['原名'])
    prime(proxy, '改名')
    expect(await titles(proxy)).toEqual(['改名'])
  })

  it('连续翻页中桌面归档生效，不复用上次排序的旧行', async () => {
    let archived: string[] = []
    const proxy = host(async () => ok({ items: [] }), async () =>
      ok({ items: [ws], archivedChangedAt: Date.now() + 50, archivedSessionIds: archived }))
    prime(proxy, '会话')
    expect(await titles(proxy, 'w')).toEqual(['会话'])
    archived = ['a']
    expect(await titles(proxy, 'w')).toEqual([])
  })

  it('冷启动时磁盘快照内只有空白会话，首个工作区列表等实际枚举', async () => {
    const proxy = host(async () => ok({ items: [row('已有记录')] }))
    prime(proxy, '未发言', 0, true)
    expect(await titles(proxy, 'w')).toEqual(['已有记录'])
  })

  it('另一宿主的快照不能在节流期内返回给当前宿主', async () => {
    const next = host(async () => ok({ items: [row('当前')] }))
    prime(host(async () => ok({ items: [] })), '上一个')
    markRosterRefreshed()
    expect(await titles(next)).toEqual(['当前'])
  })

  it('空白会话首条消息被受理后立即可见，已有会话后续发送不反复枚举', async () => {
    let count = 0
    const proxy = host(async () => { count++; return ok({ items: [row('已有首条')] }) })
    Object.assign(proxy.sessions, { prompt: async () => ok({ accepted: true }) })
    prime(proxy, '空白', Date.now(), true)
    for (const requestId of ['first', 'second']) {
      await sessionPrompt({ ...context(proxy), payload: { sessionId: 'a', requestId },
        invalidateRosterCaches: reset, invalidateSessionSearch: () => {} })
      expect(await titles(proxy, 'w')).toEqual(['已有首条'])
    }
    expect(count).toBe(1)
  })

  it('工作区接口临时不可读时不能把全局列表写成指定工作区的有效快照', async () => {
    let failed = true
    const proxy = host(async () => ok({ items: [row('其他工作区')] }), async () => {
      if (failed) throw new Error('busy')
      return ok({ items: [ws] })
    })
    const read = () => sessionList({ ...context(proxy), payload: { workspaceId: 'w-empty' } })
    expect(await read()).toMatchObject({ result: { ok: false } })
    expect(rosterTtlCache()).toBeUndefined()
    failed = false
    expect(await titles(proxy, 'w-empty')).toEqual([])
  })

  it('宿主读取失败不伪造成功空页', async () => {
    const proxy = host(async () => { throw new Error('busy') })
    expect(await sessionList(context(proxy))).toMatchObject({ result: { ok: false } })
    expect(rosterTtlCache()).toBeUndefined()
  })

  it('改名在落地后作废缓存，期间启动的读取不能盖掉新快照', async () => {
    const first = Promise.withResolvers<unknown>()
    const rename = Promise.withResolvers<unknown>()
    let count = 0
    const proxy = host(async () => ++count === 1 ? first.promise : ok({ items: [row('新')] }))
    Object.assign(proxy.sessions, { rename: () => rename.promise })
    const write = sessionRename({ ...context(proxy), invalidateRosterCaches: reset, invalidateSessionSearch: () => {} })
    const old = sessionList(context(proxy))
    rename.resolve(ok({}))
    await write
    const fresh = titles(proxy)
    first.resolve(ok({ items: [row('旧')] }))
    await old
    expect(await fresh).toEqual(['新'])
    expect(await titles(proxy)).toEqual(['新'])
    expect(processState.sessionProjectionSnapshots.get('a')?.block.values?.title).toBe('新')
  })

  it('归档先落地、较早发起的工作区请求后抵达，仍按最新归档集过滤', async () => {
    const older = Promise.withResolvers<unknown>()
    const proxy = host(async () => ok({ items: [row('隐藏')] }), () => older.promise)
    const pending = titles(proxy)
    recordArchivedIds(['a'])
    await new Promise(resolve => setTimeout(resolve, 8))
    older.resolve(ok({ items: [ws], archivedSessionIds: [] }))
    expect(await pending).toEqual([])
  })

  it('同一个目录换工作区后，列表和搜索在 TTL 内同时更新且不重新枚举列表', async () => {
    let revision = 1
    let count = 0
    const proxy = host(async () => {
      count++
      return ok({ items: [{ ...row('目录迁移'), cwd: '/extra/src' }] })
    }, async () => ok({
      items: ['w', 'b'].map((workspaceId, i) => ({
        workspaceId, path: '/' + workspaceId, sessionIds: [], resourcePaths: i + 1 === revision ? ['/extra'] : [],
      })), workspaceRevision: revision, archivedChangedAt: 1, archivedSessionIds: [],
    }))
    proxy.workspace.revision = () => revision
    expect(await titles(proxy, 'w')).toEqual(['目录迁移'])
    expect((await ordinarySearchSnapshot(proxy)).workspace.get('a')).toBe('w')
    const enumerations = count
    revision++
    expect(await titles(proxy, 'w')).toEqual([])
    expect(await titles(proxy, 'b')).toEqual(['目录迁移'])
    expect(count).toBe(enumerations)
    expect((await ordinarySearchSnapshot(proxy)).workspace.get('a')).toBe('b')
  })

  it('search and roster agree on ambiguous and authoritative workspace membership', async () => {
    const a = { workspaceId: 'a', path: 'D:/same', sessionIds: [] }
    const b = { workspaceId: 'b', path: 'D:/same', sessionIds: ['owned'] }
    const proxy = host(async () => ok({ items: ['unknown', 'owned'].map(sessionId => ({
      ...row(sessionId), sessionId, cwd: 'D:/same',
    })) }), async () => ok({ items: [a, b] }))
    const snapshot = await ordinarySearchSnapshot(proxy)
    expect(snapshot.workspace.get('owned')).toBe('b')
    expect(snapshot.workspace.has('unknown')).toBe(false)
    expect(await titles(proxy, 'a')).toEqual([])
    expect(await titles(proxy, 'b')).toEqual(['owned'])
  })

  it.each([0, 10])('does not cache live follow snapshots across frames (archive revision %s)', async revision => {
    let listed = 0
    const proxy = host(async () => ok({ items: [] }), async () =>
      ok({ items: ++listed === 1 ? [] : [ws], archivedChangedAt: revision }))
    await workspaceList(context(proxy))
    expect(await workspaceList(context(proxy))).toMatchObject(ok({ items: [ws] }))
  })

  it('工作区异常应答不会挡住下一次成功重试', async () => {
    let count = 0
    const proxy = host(async () => ok({ items: [] }), async () =>
      ++count === 1 ? { result: { ok: false } } : ok({ items: [ws] }))
    await workspaceList(context(proxy))
    expect(await workspaceList(context(proxy))).toMatchObject(ok({ items: [ws] }))
  })

  it('同一次冷搜索只枚举一次，旧请求完成不改写新搜索索引', async () => {
    const first = Promise.withResolvers<unknown>()
    let count = 0
    const proxy = host(async () => ++count === 1 ? first.promise : ok({ items: [row('新')] }))
    const a = ordinarySearchSnapshot(proxy)
    const b = ordinarySearchSnapshot(proxy)
    reset()
    const current = await ordinarySearchSnapshot(proxy)
    first.resolve(ok({ items: [row('旧')] }))
    await Promise.all([a, b])
    expect(await ordinarySearchSnapshot(proxy)).toBe(current)
    expect(count).toBe(2)
  })
})
