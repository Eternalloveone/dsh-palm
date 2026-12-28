// @vitest-environment jsdom
/**
 * history-cache: round-trip, TTL expiry, LRU trim, and graceful degradation
 * when IndexedDB is unavailable. Uses a minimal in-memory IndexedDB fake
 * covering exactly the operations the module performs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enqueuePrompt, flushOutbox, listOutbox, resetOutboxForTest } from '../platform/offline.ts'
import { readCachedTail } from './cached-tail.ts'
import { dropChatCache, saveChatCache } from './chat-cache.ts'
import { CACHE_PAGE_VERSION, clearHistoryCache, isCurrentCacheEntry, isUsableCachedPage, loadCachedHistory, mergeCachedPage, saveCachedHistory } from './history-cache.ts'

interface FakeRequest {
  result?: unknown
  error?: Error
  onsuccess?: () => void
  onerror?: () => void
}

class FakeObjectStore {
  data = new Map<string, unknown>()
  constructor(public keyPath: string) {}
  indexNames = { contains: () => true }
  index(): { getAllKeys: () => FakeRequest } {
    return {
      getAllKeys: () => {
        const req: FakeRequest = {}
        queueMicrotask(() => {
          req.result = [...this.data.keys()].sort((a, b) =>
            (this.data.get(a) as { savedAt: number }).savedAt - (this.data.get(b) as { savedAt: number }).savedAt)
          req.onsuccess?.()
        })
        return req
      },
    }
  }
  get(key: string): FakeRequest {
    const req: FakeRequest = {}
    queueMicrotask(() => { req.result = this.data.get(key); req.onsuccess?.() })
    return req
  }
  put(value: Record<string, unknown>): FakeRequest {
    const req: FakeRequest = {}
    queueMicrotask(() => { this.data.set(String(value[this.keyPath]), value); req.onsuccess?.() })
    return req
  }
  getAll(): FakeRequest {
    const req: FakeRequest = {}
    queueMicrotask(() => { req.result = [...this.data.values()]; req.onsuccess?.() })
    return req
  }
  delete(key: string): FakeRequest {
    const req: FakeRequest = {}
    queueMicrotask(() => { this.data.delete(key); req.onsuccess?.() })
    return req
  }
  clear(): FakeRequest {
    const req: FakeRequest = {}
    queueMicrotask(() => { this.data.clear(); req.onsuccess?.() })
    return req
  }
}

class FakeTransaction {
  oncomplete?: () => void
  onerror?: () => void
  onabort?: () => void
  constructor(private db: FakeDB, private storeName: string, public mode: string) {
    // Drain requests made by get/put success handlers before committing.
    const drain = (n: number): void => queueMicrotask(() => {
      if (n > 0) drain(n - 1)
      else this.oncomplete?.()
    })
    drain(5)
  }
  objectStore(_name: string): FakeObjectStore {
    return this.db.stores.get(this.storeName)!
  }
}

class FakeDB {
  stores = new Map<string, FakeObjectStore>()
  objectStoreNames = { contains: (name: string): boolean => this.stores.has(name) }
  createObjectStore(name: string, opts: { keyPath: string }): FakeObjectStore {
    const store = new FakeObjectStore(opts.keyPath)
    this.stores.set(name, store)
    return store
  }
  transaction(storeName: string, mode: string): FakeTransaction {
    return new FakeTransaction(this, storeName, mode)
  }
  close(): void {}
}

class FakeOpenRequest {
  result?: FakeDB
  error?: Error
  onupgradeneeded?: () => void
  onsuccess?: () => void
  onerror?: () => void
}

function installFakeIndexedDB(): FakeDB {
  const db = new FakeDB()
  const open = (_name: string, _version: number): FakeOpenRequest => {
    const req = new FakeOpenRequest()
    queueMicrotask(() => {
      req.result = db
      if (!db.stores.size) req.onupgradeneeded?.()
      req.onsuccess?.()
    })
    return req
  }
  ;(globalThis as unknown as { indexedDB: unknown }).indexedDB = { open }
  return db
}

function uninstallFakeIndexedDB(): void {
  delete (globalThis as unknown as { indexedDB?: unknown }).indexedDB
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
})

afterEach(() => {
  resetOutboxForTest()
  vi.useRealTimers()
  uninstallFakeIndexedDB()
})

describe('history-cache', () => {
  it('uses newer local rows after an interrupted IDB write and keeps the overlapping older prefix', async () => {
    installFakeIndexedDB()
    const row = (seq: number) => ({ kind: 'user', id: 'm' + seq, seq, time: seq * 1000, text: String(seq) })
    try {
      await saveCachedHistory('interrupted', { rows: [row(1), row(2)], maxSeq: 2, hasMore: false })
      saveChatCache('interrupted', [row(2), row(3)])
      expect(await readCachedTail('interrupted')).toEqual({ rows: [row(1), row(2), row(3)], maxSeq: 3, hasMore: false })
      saveChatCache('interrupted', [row(50)])
      expect(await readCachedTail('interrupted')).toEqual({ rows: [row(50)], maxSeq: 50, hasMore: true })
      saveChatCache('interrupted', [row(1)])
      expect((await readCachedTail('interrupted'))?.maxSeq).toBe(2)
    } finally {
      dropChatCache('interrupted')
    }
  })
  it('deletes the archive for one session and ignores a delayed save after deletion', async () => {
    const { purgeArchivedSession } = await import('../platform/teardown.ts')
    const { resetArchivedSessionIdsForTest } = await import('./list-persist.ts')
    installFakeIndexedDB()
    try {
      await saveCachedHistory('one', { id: 1 })
      await saveCachedHistory('two', { id: 2 })
      await purgeArchivedSession('one')
      await saveCachedHistory('one', { id: 'late' })
      resetArchivedSessionIdsForTest()
      expect(await loadCachedHistory('one')).toBeUndefined()
      expect(await loadCachedHistory('two')).toEqual({ id: 2 })
    } finally {
      resetArchivedSessionIdsForTest()
    }
  })

  it('returns in-memory drafts on the first successful outbox read, including persisted drafts', async () => {
    const draft = { id: 'pending', text: 'during outage', sessionId: 's', queuedAt: 2 }
    await enqueuePrompt(draft)
    installFakeIndexedDB()
    expect(await listOutbox()).toEqual([draft])
    resetOutboxForTest()
    expect(await listOutbox()).toEqual([draft])
  })

  it('rechecks the persisted claim when another tab starts sending the next item', async () => {
    const db = installFakeIndexedDB()
    for (const n of [1, 2]) await enqueuePrompt({ id: String(n), text: 'queued', sessionId: 's', queuedAt: n })
    const sent: string[] = []
    await flushOutbox(async e => {
      sent.push(e.id)
      const store = db.stores.get('outbox')!
      const entry = store.data.get('2') as { sending?: boolean }
      store.data.set('2', { ...entry, sending: true })
    })
    expect(sent).toEqual(['1'])
    expect(await listOutbox()).toMatchObject([{ id: '2', sending: true }])
  })

  it('does not send corrupted or newly archived outbox records, even if the list was read earlier', async () => {
    const { applyArchivedSessionIds, resetArchivedSessionIdsForTest } = await import('./list-persist.ts')
    const db = installFakeIndexedDB()
    const draft = { id: 'valid', sessionId: 's', text: 'ok', queuedAt: 1 }
    await enqueuePrompt(draft)
    await enqueuePrompt({ ...draft, id: 'later', sessionId: 'other', queuedAt: 2 })
    const store = db.stores.get('outbox')!
    store.data.set('bad-id', { ...draft, id: 'bad-id', sessionId: '' })
    store.data.set('bad-text', { ...draft, id: 'bad-text', text: { payload: 'untrusted' } })
    store.data.set('bad-confirm', { ...draft, id: 'bad-confirm', sending: 0 })
    try {
      expect((await listOutbox()).map(item => item.id)).toEqual(['valid', 'later'])
      const sent: string[] = []
      await flushOutbox(async item => {
        sent.push(item.id)
        applyArchivedSessionIds(['other'])
      })
      expect(sent).toEqual(['valid'])
      await expect(enqueuePrompt({ ...draft, sessionId: 'other' })).rejects.toThrow()
    } finally {
      resetArchivedSessionIdsForTest()
    }
  })

  it('round-trips a tail page per session', async () => {
    installFakeIndexedDB()
    const page = { rows: [{ id: 'm-1' }], maxSeq: 5, hasMore: false }
    await saveCachedHistory('s-1', page)
    expect(await loadCachedHistory<typeof page>('s-1')).toEqual(page)
    expect(await loadCachedHistory<typeof page>('s-2')).toBeUndefined()
  })

  it('expires entries past the TTL', async () => {
    installFakeIndexedDB()
    await saveCachedHistory('s-1', { rows: [], maxSeq: 0, hasMore: false })
    vi.setSystemTime(1_700_000_000_000 + 25 * 60 * 60 * 1000)
    expect(await loadCachedHistory('s-1')).toBeUndefined()
  })

  it('trims the oldest entries past the cap', async () => {
    installFakeIndexedDB()
    for (let index = 0; index < 55; index++) {
      await saveCachedHistory(`s-${index}`, { rows: [], maxSeq: index, hasMore: false })
    }
    // The 5 oldest (s-0..s-4) are evicted; the newest survive.
    expect(await loadCachedHistory('s-0')).toBeUndefined()
    expect(await loadCachedHistory('s-54')).toEqual({ rows: [], maxSeq: 54, hasMore: false })
  })

  it('does not deserialize other conversations on an ordinary tail write', async () => {
    const db = installFakeIndexedDB()
    await saveCachedHistory('a', { rows: [], maxSeq: 0 })
    const all = vi.spyOn(db.stores.get('history')!, 'getAll')
    await saveCachedHistory('b', { rows: [], maxSeq: 1 })
    expect(all).not.toHaveBeenCalled()
  })

  it('merges inside a single readwrite transaction and never revives expired or incompatible pages', async () => {
    const db = installFakeIndexedDB()
    const page = (seq: number) => ({ rows: [{ seq }], maxSeq: seq })
    await saveCachedHistory('s', page(1))
    vi.advanceTimersByTime(25 * 60 * 60 * 1000)
    await saveCachedHistory('s', page(2))
    expect(await loadCachedHistory('s')).toEqual(page(2))
    const store = db.stores.get('history')!
    store.data.set('s', { key: 's', v: 1, savedAt: Date.now(), page: page(5) })
    const tx = vi.spyOn(db, 'transaction')
    await saveCachedHistory('s', page(3))
    expect(tx.mock.calls).toEqual([['history', 'readwrite']])
    expect(await loadCachedHistory('s')).toEqual(page(3))
  })

  it('does not restore the previous request clock sample or transient entry state', async () => {
    installFakeIndexedDB()
    await saveCachedHistory('s', { rows: [{ seq: 1 }], maxSeq: 2, serverNow: 100, entrySnapshot: { status: 'running' } })
    expect(await loadCachedHistory('s')).toEqual({ rows: [{ seq: 1 }], maxSeq: 2 })
  })

  it('clearHistoryCache drops every entry', async () => {
    installFakeIndexedDB()
    await saveCachedHistory('s-1', { rows: [], maxSeq: 0, hasMore: false })
    await clearHistoryCache()
    expect(await loadCachedHistory('s-1')).toBeUndefined()
  })

  it('degrades gracefully when IndexedDB is unavailable', async () => {
    // No fake installed: indexedDB is undefined.
    expect(await loadCachedHistory('s-1')).toBeUndefined()
    await expect(saveCachedHistory('s-1', { rows: [], maxSeq: 0, hasMore: false })).resolves.toBeUndefined()
    await expect(clearHistoryCache()).resolves.toBeUndefined()
  })
})

describe('缓存合并只许变多（I3 单调）', () => {
  // 直接测纯函数：IndexedDB 那层是 best-effort 的通道（回环用例已在上面），
  // 这里要锁的是**合并规则本身**——它是"缓存被小页覆盖"的唯一防线。
  const page = (seqs: number[]) => ({
    rows: seqs.map(seq => ({ seq, kind: 'assistant', id: `r-${seq}`, text: '', time: seq })),
    maxSeq: Math.max(...seqs),
    hasMore: seqs[0] === 1,
  })

  it('旧的 114 行 + 新的 13 行 → 合成 114 行（小的不许把大的顶掉）', () => {
    // 真机现场：尾页按 120 行写入，被后到的一份 25 事件小页覆盖，
    // 于是再进会话的 cache-first 只画得出 13 行。
    const big = page(Array.from({ length: 114 }, (_, i) => i + 1))
    const small = page(Array.from({ length: 13 }, (_, i) => i + 102))
    const merged = mergeCachedPage(big, small)
    expect(merged.rows).toHaveLength(114)
    expect(merged.maxSeq).toBe(114)
  })

  it('同一 seq 以新到的为准（流式正文会被更新成最终版）', () => {
    const first = { rows: [{ seq: 7, kind: 'assistant', id: 'r-7', text: '流式中' }], maxSeq: 7, hasMore: false }
    const second = { rows: [{ seq: 7, kind: 'assistant', id: 'r-7', text: '最终正文' }], maxSeq: 7, hasMore: false }
    const merged = mergeCachedPage(first, second)
    expect(merged.rows).toHaveLength(1)
    expect((merged.rows[0] as { text?: string }).text).toBe('最终正文')
  })

  it('形状不认识时直接用新页（不猜）', () => {
    const merged = mergeCachedPage(undefined, { hello: 'world' })
    expect(merged).toEqual({ hello: 'world' })
  })

  it('行数有上限：合并后保留尾部 120 行', () => {
    // 2026-11-15 真机 LoAF：400 行的 IndexedDB 反序列化在主线程要 1~2 秒，
    // 而它只是为了"进会话少发一次网络请求" —— 上限降到 120（约 2~3 屏）。
    const big = page(Array.from({ length: 500 }, (_, i) => i + 1))
    const merged = mergeCachedPage(undefined, big)
    expect(merged.rows).toHaveLength(120)
    expect((merged.rows.at(-1) as { seq?: number }).seq).toBe(500)
  })

  /**
   * 历史上真实发生过的事故：同一逻辑行在"流式快照"和"宿主页"里带不同 seq，
   * 只按 seq 合并会把它留两份 —— 界面上同一条消息出现两次、id 还相同（当时 13 处）。
   * 判据：合并后同一 (turn, step) 只剩一行，且留下的是 seq 大的那份。
   */
  it('同一行不同 seq 只留一份（保留 seq 大的那份）', () => {
    const cached = {
      rows: [
        { seq: 118, turn: 3, step: 2, id: 'm-turn3-step2', kind: 'assistant', time: 1, text: 'a' },
        { seq: 119, turn: 3, step: 3, id: 'm-turn3-step3', kind: 'assistant', time: 2, text: 'b' },
      ],
      maxSeq: 119,
      hasMore: false,
    }
    const incoming = {
      rows: [
        // 同一行，宿主给了更大的 seq（流式早期写进缓存的是临时 seq）
        { seq: 130, turn: 3, step: 2, id: 'm-turn3-step2', kind: 'assistant', time: 3, text: 'a+' },
        { seq: 131, turn: 4, step: 1, id: 'm-turn4-step1', kind: 'assistant', time: 4, text: 'c' },
      ],
      maxSeq: 131,
      hasMore: false,
    }
    const merged = mergeCachedPage(cached, incoming)
    const ids = merged.rows.map(row => (row as { id?: string }).id)
    expect(ids).toEqual(['m-turn3-step3', 'm-turn3-step2', 'm-turn4-step1'])
    // 留下的是 seq 大的那份（130，不是 118）
    const kept = merged.rows.find(row => (row as { id?: string }).id === 'm-turn3-step2') as { seq?: number }
    expect(kept.seq).toBe(130)
  })

  it('交付卡与正文共享 seq 时不互相吞掉（按轮身份分家）', () => {
    const cached = {
      rows: [{ seq: 200, kind: 'turn', turn: 5, id: 'card-5', time: 2, text: '' }],
      maxSeq: 200,
      hasMore: false,
    }
    const incoming = {
      rows: [{ seq: 200, kind: 'assistant', turn: 5, step: 4, id: 'body-5-4', time: 2, text: 'body' }],
      maxSeq: 200,
      hasMore: false,
    }
    const merged = mergeCachedPage(cached, incoming)
    expect(merged.rows.map(row => (row as { id?: string }).id)).toEqual(['card-5', 'body-5-4'])
  })

  it('keeps paging available after truncation, even when the network reported a complete page', () => {
    const large = { ...page(Array.from({ length: 150 }, (_, i) => i + 1)), hasMore: false }
    expect(mergeCachedPage(undefined, large).hasMore).toBe(true)
    expect(mergeCachedPage(page([1]), large).hasMore).toBe(true)
  })

  it('does not regress the latest body or paging flag when a slower, older read finishes', () => {
    const latest = { ...page([7, 8]), hasMore: true }
    latest.rows[0]!.text = 'final'
    const merged = mergeCachedPage(latest, page([6, 7]))
    expect(merged.rows.map(row => row.seq)).toEqual([6, 7, 8])
    expect(merged.rows[1]!.text).toBe('final')
    expect(merged.hasMore).toBe(true)
  })

  it('does not stitch disconnected slices together or let an old locate result replace the tail', () => {
    const first = { ...page([1, 2, 3]), hasMore: false }
    const tail = { ...page([499, 500, 501]), hasMore: true }
    expect(mergeCachedPage(first, tail)).toEqual(tail)
    expect(mergeCachedPage(tail, first)).toEqual(tail)
    expect(mergeCachedPage(first, page([4, 5])).rows.map(row => row.seq)).toEqual([1, 2, 3, 4, 5])
    expect(mergeCachedPage({ ...first, maxSeq: 498 }, tail).rows).toHaveLength(6)
  })
})

/**
 * 形状守卫：IndexedDB 里的页可能是上一版代码写的（旧 schema / 半截写）。
 * 没有这道闸，坏形状会一路流进 `new EventFolder(...)` 抛 TypeError —— 那是没被抓住的
 * rejection，界面上表现为"没画出来"，不是设计好的降级。
 */
describe('isUsableCachedPage：读端的第一道闸', () => {
  it('正常页放行', () => {
    expect(isUsableCachedPage({ rows: [{ id: 'u1', kind: 'user', text: 'ok', time: 1, seq: 1 }], maxSeq: 1, hasMore: false })).toBe(true)
    expect(isUsableCachedPage({ rows: [], maxSeq: 0 })).toBe(true)
  })

  it('坏形状一律当没有（undefined / 非对象 / rows 不是数组 / maxSeq 不是数字 / 行不是对象）', () => {
    expect(isUsableCachedPage(undefined)).toBe(false)
    expect(isUsableCachedPage(null)).toBe(false)
    expect(isUsableCachedPage('rows')).toBe(false)
    expect(isUsableCachedPage({ maxSeq: 1 })).toBe(false)
    expect(isUsableCachedPage({ rows: [], maxSeq: '1' })).toBe(false)
    expect(isUsableCachedPage({ rows: [], maxSeq: Number.NaN })).toBe(false)
    expect(isUsableCachedPage({ rows: [1, 2], maxSeq: 2 })).toBe(false)
    expect(isUsableCachedPage({ rows: [null], maxSeq: 2 })).toBe(false)
    expect(isUsableCachedPage({ rows: [{}], maxSeq: 2 })).toBe(false)
    expect(isUsableCachedPage({ rows: [{ seq: 'bad' }], maxSeq: 2 })).toBe(false)
    expect(isUsableCachedPage({ rows: [{ seq: 1, tools: {} }], maxSeq: 2 })).toBe(false)
    expect(isUsableCachedPage({ rows: [{ seq: 1, text: 42 }], maxSeq: 2 })).toBe(false)
    expect(isUsableCachedPage({ rows: [], maxSeq: 2, hasMore: 'yes' })).toBe(false)
  })

  it('空页可用（不算坏形状：可能只是上次什么都没存）', () => {
    expect(isUsableCachedPage({ rows: [], maxSeq: 0, hasMore: true })).toBe(true)
  })

  it('never feeds malformed rows and nested arrays into the renderer or merges them back', () => {
    const row = { id: 'a2', kind: 'assistant', text: 'ok', time: 2, seq: 2 }
    const good = { rows: [row], maxSeq: 2 }
    for (const patch of [{ id: undefined }, { text: undefined }, { kind: 'other' }, { images: [null] },
      { flow: [{ kind: 'text' }] }, { tools: [{}] }, { deliverables: [{}] }, { reasoning: 8 },
      { stepTexts: [null] }, { files: [null] }, { stepSeqs: 'not an array' }, { produced: [12] }]) {
      const bad = { rows: [{ ...row, id: 'old', seq: 1, ...patch }], maxSeq: 1 }
      expect(isUsableCachedPage(bad), JSON.stringify(patch)).toBe(false)
      expect(mergeCachedPage<unknown>(bad, good)).toEqual(good)
    }
  })
})

/**
 * 缓存页版本：**改行模型就必须 +1**。
 * 老缓存不会自己消失，读端只认这个号；号不一样就当没有（并顺手删掉），
 * 否则会出现"新代码 + 老形状"的错行 —— 这正是 2026-11-01 那 13 处重复 id 的同族问题。
 */
describe('isCurrentCacheEntry：版本闸', () => {
  it('当前版本放行', () => {
    expect(isCurrentCacheEntry({ v: CACHE_PAGE_VERSION, savedAt: Date.now(), page: {} })).toBe(true)
  })

  it('老版本（v1）一律不认，哪怕形状看起来对', () => {
    expect(isCurrentCacheEntry({ v: 1, savedAt: Date.now(), page: { rows: [], maxSeq: 0 } })).toBe(false)
  })

  it('缺版本号 / 版本号不是数字 / savedAt 坏了 → 不认', () => {
    expect(isCurrentCacheEntry({ savedAt: Date.now(), page: {} })).toBe(false)
    expect(isCurrentCacheEntry({ v: '2', savedAt: Date.now(), page: {} })).toBe(false)
    expect(isCurrentCacheEntry({ v: CACHE_PAGE_VERSION, savedAt: '昨天', page: {} })).toBe(false)
    expect(isCurrentCacheEntry(undefined)).toBe(false)
    expect(isCurrentCacheEntry(null)).toBe(false)
  })
})
