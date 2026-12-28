/**
 * list-persist (v3.3 PWA cold-start store): list-page round-trips, TTL expiry,
 * corrupt data tolerance, composer drafts, pairing eviction, and the deferred
 * write path (a burst collapses into one trailing write of the newest value).
 */
// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cancelPersistedWrites,
  clearPairingCaches,
  saveLastChat,
  loadLastChat,
  dropSessionFromCaches,
  renameSessionInCaches,
  sessionListCache,
  flushPersistedWrites,
  loadDraft,
  loadPersistedList,
  maintainPersistedCaches,
  PERSIST_COALESCE_MS,
  queuePersistedList,
  removeDraft,
  saveDraft,
  savePersistedList,
  loadWorkspaceName,
  saveWorkspaceName,
} from './list-persist.ts'
import type { SessionView } from '../shared/session-view.ts'

it('上次阅读的定位信息不跨指定工作区，归档、过期和换配对都失效', () => {
  saveLastChat('wa', 'read-a')
  expect(loadLastChat('wb')).toBeUndefined()
  expect(loadLastChat('wa')).toMatchObject({ sessionId: 'read-a', workspaceId: 'wa' })
  dropSessionFromCaches('read-a')
  expect(loadLastChat()).toBeUndefined()
  saveLastChat('wa', 'read-b')
  clearPairingCaches()
  expect(loadLastChat()).toBeUndefined()
  vi.useFakeTimers()
  try {
    saveLastChat('wa', 'read-c')
    vi.setSystemTime(Date.now() + 8 * 24 * 3600 * 1000)
    expect(loadLastChat()).toBeUndefined()
  } finally { vi.useRealTimers() }
})

const row = (sessionId: string): SessionView => ({
  sessionId,
  title: `会话 ${sessionId}`,
  updatedAt: 1_700_000_000_000,
  running: false,
  blank: false,
})

it('离线工作区名按 id 隔离，过期、损坏和解除配对时不可用', () => {
  saveWorkspaceName('a', '原工作区')
  expect(loadWorkspaceName('a')).toBe('原工作区')
  expect(loadWorkspaceName('b')).toBeUndefined()
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 25 * 3600_000)
  expect(loadWorkspaceName('a')).toBeUndefined()
  localStorage.setItem('dsh-palm.workspace-name.v1.a', '{"name":{},"savedAt":' + Date.now() + '}')
  expect(loadWorkspaceName('a')).toBeUndefined()
  saveWorkspaceName('a', '新版')
  expect(loadWorkspaceName('a')).toBe('新版')
  clearPairingCaches()
  expect(loadWorkspaceName('a')).toBeUndefined()
  vi.restoreAllMocks()
})

beforeEach(() => {
  // The deferred-write queue outlives a test (module scope): drop anything a
  // previous test left armed, or its flush would resurrect data here.
  cancelPersistedWrites()
  sessionListCache.clear()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('list-persist', () => {
  it('does not resurrect a removed session when a newer list was waiting to be written', () => {
    savePersistedList('w', { rows: [row('remove'), row('old')], hasMore: true })
    queuePersistedList('w', { rows: [row('keep'), row('remove')], hasMore: false })
    queuePersistedList('new', { rows: [row('remove')], hasMore: false })
    dropSessionFromCaches('remove')
    flushPersistedWrites()
    expect(loadPersistedList('w')?.rows).toEqual([row('keep')])
    expect(loadPersistedList('new')?.rows).toEqual([])
  })

  it('updates titles even if the latest roster write has not flushed yet', () => {
    const entry = { rows: [row('target'), row('other')], cursor: 'c1', hasMore: true }
    sessionListCache.set('w', { ...entry, at: 0 })
    queuePersistedList('w', entry)
    renameSessionInCaches('target', '新标题')
    flushPersistedWrites()
    expect(loadPersistedList('w')).toMatchObject({ rows: [{ title: '新标题' }, row('other')], cursor: 'c1' })
    expect(sessionListCache.get('w')?.rows[0]?.title).toBe('新标题')
  })

  it('handles null or malformed state, inaccessible storage and a lost registry on unpair', () => {
    localStorage.setItem('dsh-palm.list.v1.w', 'null')
    localStorage.setItem('dsh-palm.draft.v1.s', 'null')
    localStorage.setItem('dsh-palm.cache-index.v1', '{}')
    expect(loadPersistedList('w')).toBeUndefined()
    expect(loadDraft('s')).toBe('')
    saveDraft('x', 'personal')
    savePersistedList('w', { rows: [row('s')], hasMore: true })
    localStorage.removeItem('dsh-palm.cache-index.v1')
    sessionListCache.set('w', { rows: [row('s')], hasMore: false, at: 0 })
    clearPairingCaches()
    expect(loadPersistedList('w')).toBeUndefined()
    expect(sessionListCache.size).toBe(0)
    expect(loadDraft('x')).toBe('')
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!
    try {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('denied') } })
      expect(loadPersistedList('w')).toBeUndefined()
      expect(loadDraft('x')).toBe('')
      expect(() => saveDraft('x', 'works')).not.toThrow()
      expect(() => clearPairingCaches()).not.toThrow()
    } finally { Object.defineProperty(globalThis, 'localStorage', storage) }
  })
  it('round-trips a list page per workspace', () => {
    savePersistedList('w-1', { rows: [row('s-1')], cursor: 'c1', hasMore: true })
    const loaded = loadPersistedList('w-1')
    expect(loaded?.rows).toEqual([row('s-1')])
    expect(loaded?.cursor).toBe('c1')
    expect(loaded?.hasMore).toBe(true)
    // Other workspaces stay independent.
    expect(loadPersistedList('w-2')).toBeUndefined()
  })

  /**
   * 真机 2026-11-15：「手机端已删除的会话，还会在会话列表里出现」。
   *
   * 抽屉首帧画的是**落盘行**，宿主那一页随后走并集合并（宿主没回的行不清空），
   * 所以删除必须把这一行从落盘页里摘掉 —— 否则下一次打开抽屉它又画回来，
   * 而且这一整次抽屉会话都去不掉它（并集保留宿主没回的行）。
   */
  it('dropSessionFromCaches 把删掉的行从每个落盘页里摘掉', () => {
    savePersistedList('w-1', { rows: [row('s-1'), row('s-2')], hasMore: false })
    savePersistedList('w-2', { rows: [row('s-3'), row('s-1')], cursor: 'c9', hasMore: true })
    dropSessionFromCaches('s-1')
    expect(loadPersistedList('w-1')?.rows.map(item => item.sessionId)).toEqual(['s-2'])
    // 别的行与分页位置不动，只是这一行没了。
    expect(loadPersistedList('w-2')?.rows.map(item => item.sessionId)).toEqual(['s-3'])
    expect(loadPersistedList('w-2')?.cursor).toBe('c9')
  })

  it('rejects expired lists (TTL) and corrupt payloads', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      savePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
      // 25 hours later the same list is gone.
      vi.setSystemTime(1_700_000_000_000 + 25 * 60 * 60 * 1000)
      expect(loadPersistedList('w-1')).toBeUndefined()
      // Corrupt JSON and out-of-schema payloads are tolerated.
      localStorage.setItem('dsh-palm.list.v1.w-2', '{not json')
      expect(loadPersistedList('w-2')).toBeUndefined()
      localStorage.setItem('dsh-palm.list.v1.w-3', JSON.stringify({ v: 99, rows: [] }))
      expect(loadPersistedList('w-3')).toBeUndefined()
      localStorage.setItem('dsh-palm.list.v1.w-4', JSON.stringify({ v: 1, rows: [{ bad: true }], savedAt: Date.now() }))
      expect(loadPersistedList('w-4')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clearPairingCaches drops every persisted key', () => {
    savePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
    // Unrelated keys survive.
    localStorage.setItem('dsh-palm.list-persist.test.unrelated', 'keep')
    clearPairingCaches()
    expect(loadPersistedList('w-1')).toBeUndefined()
    expect(localStorage.getItem('dsh-palm.list-persist.test.unrelated')).toBe('keep')
  })

  it('maintainPersistedCaches drops expired list entries only', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      savePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
      vi.setSystemTime(1_700_000_000_000 + 25 * 60 * 60 * 1000)
      // A fresh entry written "now" survives the pass.
      savePersistedList('w-2', { rows: [row('s-2')], hasMore: false })
      maintainPersistedCaches()
      expect(loadPersistedList('w-1')).toBeUndefined()
      expect(loadPersistedList('w-2')).not.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('registry-backed eviction survives a re-save of remaining keys', () => {
    savePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
    savePersistedList('w-2', { rows: [row('s-2')], hasMore: false })
    clearPairingCaches()
    expect(loadPersistedList('w-1')).toBeUndefined()
    expect(loadPersistedList('w-2')).toBeUndefined()
    // The registry itself stays usable for later saves.
    savePersistedList('w-3', { rows: [row('s-3')], hasMore: false })
    clearPairingCaches()
    expect(loadPersistedList('w-3')).toBeUndefined()
    expect(localStorage.getItem('dsh-palm.cache-index.v1')).not.toBeNull()
  })
})

describe('composer drafts', () => {
  it('round-trips a draft per session and removes on empty save', () => {
    saveDraft('s-1', '正在写的内容')
    expect(loadDraft('s-1')).toBe('正在写的内容')
    expect(loadDraft('s-2')).toBe('')
    // Empty save removes the entry.
    saveDraft('s-1', '')
    expect(loadDraft('s-1')).toBe('')
    // removeDraft is idempotent.
    removeDraft('s-1')
    expect(loadDraft('s-1')).toBe('')
  })

  it('caps a draft at the length limit', () => {
    saveDraft('s-1', 'x'.repeat(5000))
    expect(loadDraft('s-1').length).toBe(4096)
  })

  it('expires drafts after the TTL and drops them in maintenance', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      saveDraft('s-1', '旧草稿')
      vi.setSystemTime(1_700_000_000_000 + 8 * 24 * 60 * 60 * 1000)
      expect(loadDraft('s-1')).toBe('') // TTL gate on read
      // A fresh draft survives the maintenance pass.
      saveDraft('s-2', '新草稿')
      maintainPersistedCaches()
      expect(loadDraft('s-2')).toBe('新草稿')
    } finally {
      vi.useRealTimers()
    }
  })

  it('evicts the oldest drafts past the entry cap', () => {
    for (let index = 0; index < 55; index++) saveDraft(`s-${index}`, `草稿 ${index}`)
    // The 5 oldest (s-0..s-4) are gone; the newest survive.
    expect(loadDraft('s-0')).toBe('')
    expect(loadDraft('s-4')).toBe('')
    expect(loadDraft('s-54')).toBe('草稿 54')
  })

  it('clearPairingCaches drops drafts too (sensitive text must not linger)', () => {
    saveDraft('s-1', '敏感草稿')
    savePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
    clearPairingCaches()
    expect(loadDraft('s-1')).toBe('')
    expect(loadPersistedList('w-1')).toBeUndefined()
  })
})

/**
 * The persisted roster page is a whole-blob rewrite, so writing it on the
 * interaction that produced it puts a JSON.stringify plus a synchronous
 * localStorage write on the main thread exactly while the list is being
 * scrolled. These pin the deferred path: a trailing window collapses a burst
 * into one write of the newest value, the page-hide paths flush it, and a
 * pairing eviction drops it outright.
 */
describe('deferred store writes', () => {
  /**
   * Swap in a plain-object storage for one test. Counting writes cannot go
   * through `vi.spyOn(localStorage, 'setItem')`: on a CI runner the global is a
   * storage proxy, the spy silently fails to intercept, and every assertion
   * about writes turns vacuously true. A plain object behaves identically
   * everywhere and makes "how many writes" observable.
   */
  function installFakeStorage(): { writes: string[]; restore: () => void } {
    const store = new Map<string, string>()
    const writes: string[] = []
    vi.stubGlobal('localStorage', {
      get length() { return store.size },
      key: (index: number) => [...store.keys()][index] ?? null,
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { writes.push(key); store.set(key, value) },
      removeItem: (key: string) => { store.delete(key) },
      clear: () => { store.clear() },
    })
    return { writes, restore: () => { vi.unstubAllGlobals() } }
  }

  it('keeps one deferred page per workspace, newest wins', () => {
    vi.useFakeTimers()
    try {
      queuePersistedList('w-1', { rows: [row('s-1')], hasMore: true })
      queuePersistedList('w-1', { rows: [row('s-1'), row('s-2')], hasMore: false })
      queuePersistedList('w-2', { rows: [row('s-9')], hasMore: false })
      vi.advanceTimersByTime(PERSIST_COALESCE_MS)
      const w1 = loadPersistedList('w-1')
      expect(w1?.rows.map(entry => entry.sessionId)).toEqual(['s-1', 's-2'])
      expect(w1?.hasMore).toBe(false)
      expect(loadPersistedList('w-2')?.rows).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes a deferred write when the page is hidden, and cancels the timer', () => {
    const storage = installFakeStorage()
    vi.useFakeTimers()
    try {
      queuePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
      document.dispatchEvent(new Event('pagehide'))
      expect(loadPersistedList('w-1')?.rows).toHaveLength(1)
      expect(storage.writes.filter(name => name === 'dsh-palm.list.v1.w-1')).toHaveLength(1)
      // The window's timer went with the flush: advancing writes nothing more.
      vi.advanceTimersByTime(PERSIST_COALESCE_MS)
      expect(storage.writes.filter(name => name === 'dsh-palm.list.v1.w-1')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      storage.restore()
    }
  })

  it('flushes when the page goes to the background (iOS freeze path)', () => {
    vi.useFakeTimers()
    try {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      try {
        queuePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
        document.dispatchEvent(new Event('visibilitychange'))
        expect(loadPersistedList('w-1')?.rows).toHaveLength(1)
      } finally {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('an explicit flush writes now and re-arms cleanly afterwards', () => {
    vi.useFakeTimers()
    try {
      queuePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
      flushPersistedWrites()
      expect(loadPersistedList('w-1')?.rows).toHaveLength(1)
      queuePersistedList('w-2', { rows: [row('s-2')], hasMore: false })
      vi.advanceTimersByTime(PERSIST_COALESCE_MS)
      expect(loadPersistedList('w-2')?.rows).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clearPairingCaches drops queued writes instead of resurrecting them', () => {
    vi.useFakeTimers()
    try {
      savePersistedList('w-1', { rows: [row('s-1')], hasMore: false })
      queuePersistedList('w-1', { rows: [row('s-1'), row('s-2')], hasMore: false })
      clearPairingCaches()
      vi.advanceTimersByTime(PERSIST_COALESCE_MS * 2)
      expect(loadPersistedList('w-1')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sweeps the retired reading bookmarks a phone may still carry', () => {
    // 2026-10-20: the 「回到上次」 chip was removed. Phones that ran an older
    // build still hold v1/v2/v3 records, so the maintenance pass must drop them
    // (nothing else reads or writes that store any more).
    const keys = [
      'dsh-palm.reading.v1.s-old',
      'dsh-palm.reading.v2.s-old',
      'dsh-palm.reading.v3.s-old',
    ]
    for (const key of keys) localStorage.setItem(key, JSON.stringify({ t: Date.now(), v: 3 }))
    localStorage.setItem('dsh-palm.cache-index.v1', JSON.stringify(keys))
    maintainPersistedCaches()
    for (const key of keys) expect(localStorage.getItem(key)).toBeNull()
  })

  it('clearPairingCaches drops the retired reading bookmarks too', () => {
    const keys = ['dsh-palm.reading.v2.s-old', 'dsh-palm.reading.v3.s-old']
    for (const key of keys) localStorage.setItem(key, JSON.stringify({ t: Date.now(), v: 5 }))
    localStorage.setItem('dsh-palm.cache-index.v1', JSON.stringify(keys))
    clearPairingCaches()
    for (const key of keys) expect(localStorage.getItem(key)).toBeNull()
  })
})
