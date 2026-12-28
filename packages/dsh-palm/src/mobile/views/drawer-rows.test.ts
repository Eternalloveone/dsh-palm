/**
 * 抽屉会话行的纯函数契约（2026-11-10「只剩当前会话」的回归网）。
 *
 * 核心断言只有一条：**归属靠 `cwd` 路径这个事实，不靠带 TTL 的 `sessionIds` 索引**。
 * 索引落后时（只剩当前会话那条），按索引过滤会把整张列表滤没 —— 这就是实机看到的样子。
 *
 * 行右侧「什么时候」的文案已搬到 `ui/drawer-when.test.ts`（函数也住 ui 层了）。
 */
import { describe, expect, it } from 'vitest'
import { finishedIdSet, mergeDrawerRows, orderDrawerRows, paintDrawerRows, pathKey, sameIdSet, scopedToWorkspace, taskLabelOf } from './drawer-rows.ts'
import { drawerBucketOf } from '../ui/session-drawer.tsx'
import type { SessionView } from '../shared/session-view.ts'

const view = (sessionId: string, updatedAt: number, cwd?: string, title = sessionId): SessionView => ({
  sessionId,
  title,
  updatedAt,
  running: false,
  blank: false,
  ...(cwd === undefined ? {} : { cwd }),
})

describe('pathKey', () => {
  it('反斜杠/大小写/尾斜杠都归一', () => {
    expect(pathKey('D:\\proj\\dsh-palm\\')).toBe('d:/proj/dsh-palm')
    expect(pathKey('d:/PROJ/Dsh-Palm')).toBe('d:/proj/dsh-palm')
    expect(pathKey(undefined)).toBe('')
  })
})

describe('scopedToWorkspace', () => {
  it('A5 prefers explicit membership for shared roots and leaves ambiguous legacy rows unassigned', () => {
    const a = { workspaceId: 'a', path: 'D:/repo', sessionIds: ['s1'] }
    const b = { workspaceId: 'b', path: 'D:/REPO', sessionIds: ['s2'] }
    const all = ['s1', 's2', 'unknown'].map(id => view(id, 1, 'D:/repo'))
    for (const directory of [[a, b], [b, a]]) {
      for (const target of directory) {
        expect(scopedToWorkspace(all, { ...target, directory }, 'global').map(row => row.sessionId))
          .toEqual(target.sessionIds)
      }
    }
  })

  it('A6 keeps owned sessions outside the current root even after a directory change', () => {
    const target = { workspaceId: 'a', path: 'D:/repo', sessionIds: ['s1'] }
    const other = { workspaceId: 'b', path: 'D:/second', sessionIds: [] }
    const entries = [view('s1', 1, 'D:/second')]
    const directory = [target, other]
    expect(scopedToWorkspace(entries, { ...target, directory })).toEqual(entries)
    expect(scopedToWorkspace(entries, { ...other, directory })).toEqual([])
  })

  const rows = [
    view('s1', 300, 'D:\\proj\\dsh-palm'),
    view('s2', 200, 'D:\\proj\\dsh-palm\\packages\\palm'),
    view('s3', 100, 'D:\\proj\\ProjectA'),
    view('s4', 50),
  ]

  it('按 cwd 过滤：工作区目录本身与它下面的子目录都算', () => {
    const scoped = scopedToWorkspace(rows, { path: 'D:\\proj\\dsh-palm', sessionIds: [] })
    expect(scoped.map(row => row.sessionId)).toEqual(['s1', 's2'])
  })

  it('索引落后（sessionIds 只有当前这一条）时仍按路径给全量，不会只剩当前会话', () => {
    const scoped = scopedToWorkspace(rows, { path: 'D:\\proj\\dsh-palm', sessionIds: ['s1'] })
    expect(scoped.map(row => row.sessionId)).toEqual(['s1', 's2'])
  })

  it('没有 cwd 的老宿主：退回 sessionIds', () => {
    const legacy = [view('a', 10), view('b', 20)]
    const scoped = scopedToWorkspace(legacy, { path: 'D:\\proj\\x', sessionIds: ['b'] })
    expect(scoped.map(row => row.sessionId)).toEqual(['b'])
  })

  it('宿主返回已过滤的旧版页面没有任何归属信息时保留，明确冲突的页和全局兜底页不混入', () => {
    const empty = { path: 'D:/proj/elsewhere', sessionIds: ['zzz'] }
    expect(scopedToWorkspace([view('legacy', 1)], empty)).toHaveLength(1)
    expect(scopedToWorkspace(rows, empty)).toEqual([])
    expect(scopedToWorkspace([view('legacy', 1)], empty, 'global')).toEqual([])
    expect(scopedToWorkspace(rows, {}, 'global')).toEqual([])
  })

  it('全局补查同时兼容旧记录的显式归属，嵌套工作区的记录由最长匹配目录认领', () => {
    const directory = [{ workspaceId: 'outer', path: 'D:/proj' }, { workspaceId: 'nested', path: 'D:/proj/dsh-palm' }]
    const scoped = scopedToWorkspace(rows, { ...directory[0]!, directory, sessionIds: ['s4'] }, 'global')
    expect(scoped.map(row => row.sessionId)).toEqual(['s3', 's4'])
  })

  it('路径大小写/斜杠不同也算同一个工作区', () => {
    const scoped = scopedToWorkspace([view('s1', 1, 'd:/PROJ/dsh-palm/')], { path: 'D:\\proj\\dsh-palm' })
    expect(scoped.map(row => row.sessionId)).toEqual(['s1'])
  })
})

describe('orderDrawerRows（抽屉的排序只此一处）', () => {
  const row = (id: string, updatedAt: number) => ({ sessionId: id, title: id, preview: undefined, turns: undefined, cwd: undefined, running: false, blank: false, updatedAt })

  it('当前会话钉在第一行，其余按更新时间从新到旧', () => {
    const rows = [row('a', 300), row('b', 100), row('cur', 500)]
    // cur 本来就是最新：顺序不变
    expect(orderDrawerRows(rows, 'cur').map(r => r.sessionId)).toEqual(['cur', 'a', 'b'])
    // cur 是最老的那条：仍然钉第一行（不是掉到最后）
    const old = [row('a', 300), row('cur', 50), row('b', 100)]
    expect(orderDrawerRows(old, 'cur').map(r => r.sessionId)).toEqual(['cur', 'a', 'b'])
  })

  it('同一份数据永远给出同一个顺序（同刻按 sessionId 兜底）', () => {
    const rows = [row('b', 100), row('a', 100), row('c', 100)]
    expect(orderDrawerRows(rows).map(r => r.sessionId)).toEqual(['a', 'b', 'c'])
    // 入参顺序换了，结果不变
    expect(orderDrawerRows([...rows].reverse()).map(r => r.sessionId)).toEqual(['a', 'b', 'c'])
  })

  describe('用户主动置顶（pinnedIds）', () => {
    it('置顶组整体排最前，组内仍按时间倒序', () => {
      const rows = [row('a', 300), row('b', 200), row('c', 100)]
      const order = orderDrawerRows(rows, undefined, new Set(['c', 'b']))
      expect(order.map(r => r.sessionId)).toEqual(['b', 'c', 'a'])
    })

    it('置顶优先于「当前会话」：当前会话没被钉住就排在置顶组之后', () => {
      const rows = [row('a', 300), row('cur', 50), row('b', 100)]
      const order = orderDrawerRows(rows, 'cur', new Set(['b']))
      expect(order.map(r => r.sessionId)).toEqual(['b', 'cur', 'a'])
    })

    it('当前会话也在置顶组里时只出现一次', () => {
      const rows = [row('a', 300), row('b', 100)]
      const order = orderDrawerRows(rows, 'a', new Set(['a']))
      expect(order.map(r => r.sessionId)).toEqual(['a', 'b'])
    })

    it('空置顶集合等价于没传（老行为不变）', () => {
      const rows = [row('a', 300), row('cur', 50), row('b', 100)]
      expect(orderDrawerRows(rows, 'cur', new Set()).map(r => r.sessionId))
        .toEqual(orderDrawerRows(rows, 'cur').map(r => r.sessionId))
    })

    it('置顶的会话不在当前页时不报错（分页常见）', () => {
      const rows = [row('a', 300), row('b', 100)]
      expect(orderDrawerRows(rows, undefined, new Set(['ghost'])).map(r => r.sessionId)).toEqual(['a', 'b'])
    })
  })

  it('第一帧与刷新后同一顺序：钉住当前会话 + 时间倒序', () => {
    // 打开时：当前会话（老）+ 缓存行
    const paint = orderDrawerRows([row('cur', 50), row('a', 300), row('b', 100)], 'cur')
    // 一秒后宿主回一页（含更新后的 cur）再合并
    const refreshed = mergeDrawerRows(
      [row('a', 300), row('b', 100), row('cur', 60)],
      paint,
      'cur',
    )
    expect(paint.map(r => r.sessionId)).toEqual(refreshed.map(r => r.sessionId))
  })

  it('钉住的会话不在列表里时退回纯时间排序', () => {
    expect(orderDrawerRows([row('a', 10), row('b', 20)], 'ghost').map(r => r.sessionId)).toEqual(['b', 'a'])
  })
})

/**
 * 2026-11-11 用户：「一打开侧边栏，会话就从『更早』跳到『今天』」。
 *
 * 从 HUD / 搜索 / URL 直接进会话时，路由里的 `updatedAt` 是 0。首帧拿 0 分桶会归「更早」，
 * 后台宿主页一到换成真实时间就跳回今天。所以首帧必须把时间补上。
 */
describe('paintDrawerRows：首帧的时间戳不许是 0', () => {
  it('当前会话 updatedAt=0：用缓存里同一个会话的真实时间', () => {
    const now = new Date(2026, 10, 11, 21, 30).getTime()
    const cached = [view('cur', new Date(2026, 10, 11, 9, 0).getTime()), view('old', new Date(2026, 9, 1).getTime())]
    const rows = paintDrawerRows(view('cur', 0), cached, now)
    expect(rows[0]!.updatedAt).toBe(new Date(2026, 10, 11, 9, 0).getTime())
    expect(drawerBucketOf(rows[0]!.updatedAt, now)).toBe('今天')
  })

  it('缓存里也没有：先用「此刻」，归「今天」而不是「更早」', () => {
    const now = new Date(2026, 10, 11, 21, 30).getTime()
    const rows = paintDrawerRows(view('cur', 0), [], now)
    expect(rows[0]!.updatedAt).toBe(now)
    expect(drawerBucketOf(rows[0]!.updatedAt, now)).toBe('今天')
  })

  it('已经有真实时间的不动它（老会话照样在「更早」）', () => {
    const now = new Date(2026, 10, 11, 21, 30).getTime()
    const old = new Date(2026, 9, 1, 10, 0).getTime()
    const rows = paintDrawerRows(view('cur', old), [view('cur', now)], now)
    expect(rows[0]!.updatedAt).toBe(old)
    expect(drawerBucketOf(rows[0]!.updatedAt, now)).toBe('更早')
  })
})

describe('paintDrawerRows：别的工作区的当前会话不进这张表', () => {
  const here = 'D:\\proj\\dsh-palm'
  const cached = [view('mine', 200, here, '本工作区')]

  it('当前会话明确属于别的工作区目录：不钉、也不画（2026-11-16 真机）', () => {
    const rows = paintDrawerRows(view('foreign', 300, 'D:\\proj\\DP503', '别的工作区'), cached, 1_000, undefined, here)
    expect(rows.map(row => row.sessionId)).toEqual(['mine'])
  })

  it('在子目录里的会话仍算本工作区，照旧钉第一行', () => {
    const rows = paintDrawerRows(view('sub', 100, `${here}\\packages\\palm`), cached, 1_000, undefined, here)
    expect(rows.map(row => row.sessionId)).toEqual(['sub', 'mine'])
  })

  it('cwd 缺失（深链 / 新会话）或没传工作区路径：保持原行为，仍然钉住', () => {
    expect(paintDrawerRows(view('deep', 300), cached, 1_000, undefined, here)[0]!.sessionId).toBe('deep')
    expect(paintDrawerRows(view('foreign', 300, 'D:\\proj\\DP503'), cached, 1_000)[0]!.sessionId).toBe('foreign')
  })
})

describe('mergeDrawerRows', () => {
  it('并集去重、按更新时间倒序，宿主回空页也不清空已在显示的行', () => {
    const shown = [view('cur', 100, 'D:\\proj\\dsh-palm', '当前会话')]
    expect(mergeDrawerRows([], shown).map(row => row.sessionId)).toEqual(['cur'])
    const merged = mergeDrawerRows([view('new', 300), view('cur', 100)], shown)
    expect(merged.map(row => row.sessionId)).toEqual(['new', 'cur'])
  })

  it('同一会话以宿主这一页为准（标题等字段更新），不会出现两行', () => {
    const merged = mergeDrawerRows([view('s', 5, undefined, '新标题')], [view('s', 5, undefined, '旧标题')])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.title).toBe('新标题')
  })

  /**
   * 真机 2026-11-11：「每次打开侧边栏，会话次序就重新变动」。
   *
   * 运行中的会话 updatedAt 每几秒刷新一次；合并时若按 updatedAt 重排，它每次
   * 打开都会往上浮一位。合并必须**保住正在显示的顺序**，只换字段。
   */
  it('宿主页让某行 updatedAt 变大时不重排（打开过程中顺序冻结）', () => {
    const shown = [view('a', 100), view('b', 200)]
    const merged = mergeDrawerRows([view('a', 900), view('b', 200)], shown)
    expect(merged.map(row => row.sessionId)).toEqual(['a', 'b'])
    // 字段仍然更新成了宿主那一版（时间变大 = 它确实有新活动）
    expect(merged[0]!.updatedAt).toBe(900)
  })

  it('宿主页里的新会话按时间插到应该在的位置，不一律追加到末尾', () => {
    const shown = [view('a', 100), view('b', 50)]
    const merged = mergeDrawerRows([view('a', 100), view('b', 50), view('new', 300), view('mid', 75)], shown)
    expect(merged.map(row => row.sessionId)).toEqual(['new', 'a', 'mid', 'b'])
  })
})

/**
 * 「任务」入口小字（2026-11-13 改口径）：在跑数取全局权威集合、刚完成数取宿主 24h 账本，
 * 与「任务」页一致。真机现象是入口写「4 条」、任务页只有 3 个在跑 —— 本地账本（7 天、
 * 跨工作区）撑出来的那一条就是这么来的。
 */
describe('taskLabelOf', () => {
  const NOW = 1_700_000_000_000
  const done = (sessionId: string, ageMs = 60_000): { sessionId: string; finishedAt: number } =>
    ({ sessionId, finishedAt: NOW - ageMs })

  it('在跑 + 刚完成两段都写出来', () => {
    expect(taskLabelOf(['a', 'b', 'c'], [done('z')], NOW)).toBe('3 在跑 · 1 刚完成')
  })

  it('只有一种时只写那一段', () => {
    expect(taskLabelOf(['a'], [], NOW)).toBe('1 在跑')
    expect(taskLabelOf([], [done('z')], NOW)).toBe('1 刚完成')
  })

  it('都没有时给 undefined（入口整行不画）', () => {
    expect(taskLabelOf([], [], NOW)).toBeUndefined()
  })

  it('超过 24 小时的不算刚完成；仍在跑的不重复计', () => {
    expect(taskLabelOf(['a'], [done('z', 25 * 60 * 60_000), done('a')], NOW)).toBe('1 在跑')
  })

  it('集合里重复的同一 id 只算一次', () => {
    expect(taskLabelOf(['x', 'x'], [done('z'), done('z')], NOW)).toBe('1 在跑 · 1 刚完成')
  })
})

describe('finishedIdSet：「完成」集合取本地账本 ∪ 宿主账本', () => {
  const NOW = 1_790_000_000_000
  const run = (id: string, ago: number) => ({ sessionId: id, finishedAt: NOW - ago })

  it('两份账本取并集：本地漏帧也能亮「完成」', () => {
    const ids = finishedIdSet([run('a', 60_000), run('b', 120_000)], NOW)
    expect([...ids].sort()).toEqual(['a', 'b'])
  })

  it('超过 24 小时的不算「刚完成」', () => {
    const ids = finishedIdSet([run('old', 25 * 3_600_000), run('fresh', 3_600_000)], NOW)
    expect([...ids]).toEqual(['fresh'])
  })

  it('sameIdSet 相比内容而不是引用（避免每拍重渲染）', () => {
    expect(sameIdSet(new Set(['a', 'b']), new Set(['b', 'a']))).toBe(true)
    expect(sameIdSet(new Set(['a']), new Set(['a', 'b']))).toBe(false)
    expect(sameIdSet(new Set(), new Set())).toBe(true)
  })
})
