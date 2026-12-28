import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ApiProxy } from '../api-proxy-types.ts'
import { hydrateSessionRoster, rosterOwnedCache, rosterTtlCache, setRosterFile, setRosterOwnedCache, setRosterTtlCache } from './session-roster.ts'

const proxy = {} as ApiProxy
const row = { sessionId: 'ok', updatedAt: 12 }
let base: string
function hydrate(snapshot: unknown): void {
  const file = join(base, 'roster-snapshot.json')
  writeFileSync(file, JSON.stringify(snapshot))
  setRosterFile(file)
  hydrateSessionRoster(proxy)
}
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'palm-roster-')) })
afterEach(() => {
  setRosterFile(undefined)
  setRosterTtlCache(undefined)
  setRosterOwnedCache(undefined)
  rmSync(base, { recursive: true, force: true })
})

describe('花名册落盘快照', () => {
  it('工作区索引损坏时整份放弃，不留下未经校验的行', () => {
    hydrate({ rawItems: [row], owned: [['w', null]] })
    expect(rosterTtlCache()).toBeUndefined()
    expect(rosterOwnedCache()).toBeUndefined()
  })

  it('快照可重新加载，切换目录不能透出上一份数据', () => {
    hydrate({ rawItems: [row], archivedIds: ['old'], owned: [['w', ['ok']]] })
    expect(rosterTtlCache()?.rawItems).toEqual([row])
    expect(rosterOwnedCache()?.get('w')).toEqual(new Set(['ok']))
    setRosterFile(join(base, 'elsewhere.json'))
    hydrateSessionRoster(proxy)
    expect(rosterTtlCache()).toBeUndefined()
    expect(rosterOwnedCache()).toBeUndefined()
  })

  it.each([null, {}, { ...row, updatedAt: 'yesterday' }, { ...row, projections: { values: null } }])(
    '跳过损坏的快照行 %j 并要求重新读取', invalid => {
      hydrate({ rawItems: [row, invalid] })
      expect(rosterTtlCache()).toBeUndefined()
    },
  )

  it('老宿主无归属字段，与明确存在但没有成员的工作区区分', () => {
    hydrate({ rawItems: [row] })
    expect(rosterTtlCache()?.rawItems).toEqual([row])
    expect(rosterOwnedCache()).toBeUndefined()
  })
})
