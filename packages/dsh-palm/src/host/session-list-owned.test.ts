/**
 * 归属表 = `sessionIds` ∪ 按 `cwd` 推出来的归属（2026-11-10「抽屉只剩当前会话」）。
 *
 * `sessionIds` 是带 TTL 的索引，落后一拍时按它过滤会把绝大多数行滤掉。`cwd` 与
 * `path` 是两端都能看到的事实，所以宿主侧也要并进来；而且必须**最长前缀优先**，
 * 否则父工作区会把子工作区的会话抢走。
 */
import { describe, expect, it } from 'vitest'
import { normalizeWorkspacePath, ownedByWorkspaces } from './session-list.ts'

describe('normalizeWorkspacePath', () => {
  it('反斜杠/大小写/尾斜杠归一', () => {
    expect(normalizeWorkspacePath('D:\\proj\\Alpha\\')).toBe('d:/proj/alpha')
    expect(normalizeWorkspacePath(undefined)).toBe('')
  })
})

describe('ownedByWorkspaces', () => {
  it('uses declared membership before paths and never assigns an unowned shared root by accident', () => {
    const a = { workspaceId: 'a', path: 'D:/repo', sessionIds: ['owned'] }
    const b = { workspaceId: 'b', path: 'D:/repo' }
    const c = { workspaceId: 'c', path: 'D:/other' }
    const result = ownedByWorkspaces([a, b, c], [
      { sessionId: 'unknown', cwd: 'D:/repo' }, { sessionId: 'owned', cwd: 'D:/other' },
    ])
    expect([...result.get('a')!]).toEqual(['owned'])
    expect(result.get('b')?.size).toBe(0)
    expect(result.get('c')?.size).toBe(0)
  })

  const workspaces = [
    { workspaceId: 'ws-parent', path: 'D:\\proj\\Alpha', sessionIds: ['p0'] },
    { workspaceId: 'ws-child', path: 'D:\\proj\\Alpha\\1.Code\\07.FEP', sessionIds: [] },
    { workspaceId: 'ws-other', path: 'D:\\proj\\dsh-palm' },
  ]
  const rows = [
    { sessionId: 'p0', cwd: 'D:\\proj\\Alpha' },
    { sessionId: 'p1', cwd: 'D:\\proj\\Alpha\\notes' },
    { sessionId: 'c1', cwd: 'D:\\proj\\Alpha\\1.Code\\07.FEP' },
    { sessionId: 'c2', cwd: 'D:\\proj\\Alpha\\1.Code\\07.FEP\\sub' },
    { sessionId: 'o1', cwd: 'D:/PROJ/dsh-palm' },
    { sessionId: 'none', cwd: 'D:\\elsewhere' },
  ]

  const owned = ownedByWorkspaces(workspaces, rows)
  const of = (id: string): string[] => [...(owned.get(id) ?? [])].sort()

  it('sessionIds 里的会话照旧保留', () => {
    expect(of('ws-parent')).toContain('p0')
  })

  it('cwd 落在工作区目录下就算归属（子目录也算）', () => {
    expect(of('ws-parent')).toEqual(['p0', 'p1'])
  })

  it('嵌套工作区按最长前缀归属：父工作区不抢子工作区的会话', () => {
    expect(of('ws-child')).toEqual(['c1', 'c2'])
    expect(of('ws-parent')).not.toContain('c1')
  })

  it('大小写/斜杠不同的路径照样认得', () => {
    expect(of('ws-other')).toEqual(['o1'])
  })

  it('谁都不在的 cwd 不归给任何人', () => {
    const all = [...owned.values()].flatMap(set => [...set])
    expect(all).not.toContain('none')
  })
})
