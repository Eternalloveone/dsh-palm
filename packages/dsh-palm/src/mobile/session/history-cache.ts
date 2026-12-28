/**
 * IndexedDB history cache: the last-known folded tail page per session, so
 * reopening a session paints instantly (stale-while-revalidate) and an
 * offline reopen still shows the last-known history instead of a blank
 * skeleton. The outbox and history archive share the Palm database.
 *
 * Storage is best-effort everywhere: quota/private-mode failures disable the
 * cache silently (the network path still serves the chat).
 * @module dsh-palm/mobile/history-cache
 */

import { ensurePersistentStorage } from '../platform/storage.ts'
import { CACHE_POLICIES } from '../kernels/cache-policies.ts'

import { palmStore } from '../platform/palm-db.ts'
import { isArchivedSessionId } from './list-persist.ts'
/** A cached tail page is a boot scaffold; the network refresh replaces it
 *  within seconds, so a generous TTL is safe (stale rows never persist long
 *  in view). 数字来自策略表（W4-5），这里不再各写一份。 */
import { rowIdentity, type RenderMessage } from '../render/messages.ts'
import { disconnectedTail } from './history-continuity.ts'

const HISTORY_TTL_MS = CACHE_POLICIES.historyArchive.ttlMs
/** Entry cap: evict the oldest (by savedAt) past this so a long-lived page
 *  never grows the store without limit. */
const HISTORY_MAX_ENTRIES = CACHE_POLICIES.historyArchive.maxEntries

/**
 * 缓存页形状的版本号。**改行模型/改缓存页字段就必须 +1**：
 * 老缓存留在库里不会自己消失，读端只认这个号，号不一样就当没有并顺手删掉。
 *
 * 历史：
 *   v1 → v2（2026-11-07）：行身份改按 `rowIdentity`（轮/步）判定、合并时按身份折叠，
 *   并加了 turn/step/partId 相关字段。v1 的页在新折叠口径下可能出错行，**一律不再使用**。
 */
export const CACHE_PAGE_VERSION = CACHE_POLICIES.historyArchive.version

/** One cached tail page (the caller's page type rides the generic). */
interface HistoryCacheEntry<T> {
  key: string
  v: number
  savedAt: number
  page: T
}

/**
 * 这条缓存还能不能用（版本 + 时间戳）。导出来是为了让读端与测试共用同一条口径 ——
 * 以前 `v` 判断是写死在读路径里的字面量 1，改版本时容易只改一处。
 */
export function isCurrentCacheEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false
  const candidate = entry as { v?: unknown; savedAt?: unknown }
  if (candidate.v !== CACHE_PAGE_VERSION) return false
  return typeof candidate.savedAt === 'number' && Number.isFinite(candidate.savedAt)
}

function fresh<T>(entry: HistoryCacheEntry<T> | undefined): entry is HistoryCacheEntry<T> {
  if (!entry || !isCurrentCacheEntry(entry)) return false
  const age = Date.now() - entry.savedAt
  return age >= 0 && age <= HISTORY_TTL_MS
}

/** Cached timestamps are not live clock samples. Accept the old snapshot paging alias. */
function archive<T>(page: T): T {
  if (!page || typeof page !== 'object') return page
  const copy = { ...page } as Record<string, unknown>
  delete copy['entrySnapshot']
  delete copy['serverNow']
  if (copy['hasMore'] === undefined && typeof copy['hasOlder'] === 'boolean') copy['hasMore'] = copy['hasOlder']
  delete copy['hasOlder']
  return copy as T
}

export async function loadCachedHistory<T>(sessionId: string): Promise<T | undefined> {
  if (isArchivedSessionId(sessionId)) return undefined
  try {
    return await palmStore<T | undefined>('history', 'readwrite', (store, result) => {
      const get = store.get(sessionId)
      get.onsuccess = () => {
        const entry = get.result as HistoryCacheEntry<T> | undefined
        if (fresh(entry)) result(archive(entry.page))
        else if (entry !== undefined) store.delete(sessionId)
      }
    })
  } catch {
    return undefined
  }
}

/**
 * 工具参数/推理文本在缓存里的上限（字符）。
 *
 * 2026-11-15 真机 LoAF：进会话时 `IDBRequest.onsuccess` 在主线程要 300~2137ms，
 * `script` 吃满整帧。体积大头是每个工具调用的原始参数和推理全文 —— 而这两样
 * 在界面上**默认都是折叠的**。缓存只为「秒开第一屏」，不需要它们完整；
 * 网络页到达后会覆盖成完整版。
 */
const CACHE_TOOL_ARGUMENT_CAP = 400
const CACHE_REASONING_CAP = 2_000

/** 写盘前裁剪：正文 `text` 不动（那是用户要看的东西），只压折叠区的内容。 */
function slimForCache<T>(page: T): T {
  const rows = (page as { rows?: unknown }).rows
  if (!Array.isArray(rows)) return page
  const slimmed = rows.map((row) => {
    if (typeof row !== 'object' || row === null) return row
    const record = row as { tools?: unknown; reasoning?: unknown }
    const patch: Record<string, unknown> = {}
    if (Array.isArray(record.tools)) {
      patch['tools'] = record.tools.map((tool) => {
        if (typeof tool !== 'object' || tool === null) return tool
        const args = (tool as { arguments?: unknown }).arguments
        if (typeof args !== 'string' || args.length <= CACHE_TOOL_ARGUMENT_CAP) return tool
        return { ...(tool as object), arguments: args.slice(0, CACHE_TOOL_ARGUMENT_CAP) }
      })
    }
    if (typeof record.reasoning === 'string' && record.reasoning.length > CACHE_REASONING_CAP) {
      patch['reasoning'] = record.reasoning.slice(0, CACHE_REASONING_CAP)
    }
    return Object.keys(patch).length === 0 ? row : { ...(row as object), ...patch }
  })
  return { ...(page as object), rows: slimmed } as T
}

export async function saveCachedHistory<T>(sessionId: string, page: T): Promise<void> {
  if (isArchivedSessionId(sessionId)) return
  try {
    // The read, identity merge and eviction must serialize against other writers.
    await palmStore('history', 'readwrite', store => {
      const get = store.get(sessionId)
      get.onsuccess = () => {
        if (isArchivedSessionId(sessionId)) return
        const previous = get.result as HistoryCacheEntry<T> | undefined
        const oldPage = fresh(previous) ? archive(previous.page) : undefined
        const merged = slimForCache(mergeCachedPage(oldPage, archive(page)))
        const put = store.put({ key: sessionId, v: CACHE_PAGE_VERSION, savedAt: Date.now(), page: merged })
        if (previous !== undefined) return
        // Keys only: deserializing every conversation on each write blocked the UI.
        put.onsuccess = () => {
          const keys = store.index('savedAt').getAllKeys()
          keys.onsuccess = () => {
            const oldest = keys.result.filter(key => key !== sessionId)
            for (const key of oldest.slice(0, Math.max(0, oldest.length + 1 - HISTORY_MAX_ENTRIES))) {
              store.delete(key)
            }
          }
        }
      }
    })
    void ensurePersistentStorage()
  } catch {
    // Quota/private mode: storage must never hold up the live chat.
  }
}

/**
 * 缓存里留多少行。
 *
 * 2026-11-15 真机（安卓 Chrome，LoAF 数据）：`CACHE_MAX_ROWS = 400` 时，
 * 每次从 IndexedDB 取历史档案的 `IDBRequest.onsuccess` 在主线程上要
 * **300~2137ms**，32 个长帧几乎全是它 —— `script` 占满、`style`/`render` 都是 0。
 * 也就是说：为了让"进会话即全都在"少发一次网络请求，付出的代价是进来先冻一两秒。
 *
 * 400 → 120（约 2~3 屏）：首屏照样秒开，索引反序列化的量降到三分之一以下；
 * 更早的历史照旧由 hasOlder / 「加载更早」补齐。
 */
const CACHE_MAX_ROWS = 120

/**
 * Merge by logical row, never by sequence alone: a final body and its turn
 * report may share a sequence. On equal row versions trust the newer cut.
 */
export function mergeCachedPage<T>(existing: T | undefined, incoming: T): T {
  type Page = { rows?: unknown; maxSeq?: number }
  const previous = existing as Page | undefined
  const next = incoming as Page
  if (!Array.isArray(next?.rows)) return incoming
  const cap = (page: T, rows: unknown[]): T => rows.length > CACHE_MAX_ROWS
    ? { ...page, rows: rows.slice(-CACHE_MAX_ROWS), hasMore: true }
    : { ...page, rows }
  if (!isUsableCachedPage(previous) || !Number.isFinite(next.maxSeq)) return cap(incoming, next.rows)

  const later = previous.maxSeq! > next.maxSeq!
  const newest = later ? existing! : incoming
  const [olderRows, newerRows] = later ? [next.rows, previous.rows] : [previous.rows, next.rows]
  if (olderRows.every(Boolean) && newerRows.every(Boolean)
    && disconnectedTail(olderRows, Math.min(previous.maxSeq!, next.maxSeq!), newerRows)) {
    return cap(newest, newerRows)
  }
  const byIdentity = new Map<string, RenderMessage>()
  for (const rows of [olderRows, newerRows]) {
    for (const row of rows as RenderMessage[]) {
      if (!Number.isFinite(row?.seq)) return cap(incoming, next.rows)
      const key = rowIdentity(row)
      const saved = byIdentity.get(key)
      if (saved === undefined || saved.seq <= row.seq) byIdentity.set(key, row)
    }
  }
  return cap(newest, [...byIdentity.values()].sort((a, b) => a.seq - b.seq))
}

/**
 * 缓存页能不能用（**读端的第一道闸**）。
 *
 * IndexedDB 里的东西是**上一版代码**写的：旧 schema、半截写、手工改过的库都可能出现。
 * 没有这道闸，坏形状会一路流到 `new EventFolder(...)` 里抛 TypeError ——
 * 界面上只是"没画出来"，但那是**没被抓住的 rejection**，不是设计好的降级。
 *
 * 行和嵌套内容都要能安全地交给渲染器。
 * 不认识的形状一律当没有（宁可白屏 200ms 等网络页，也不要画出半页错行）。
 */
export function isUsableCachedPage(page: unknown): page is { rows: RenderMessage[]; maxSeq: number; hasMore?: boolean } {
  if (typeof page !== 'object' || page === null) return false
  const candidate = page as { rows?: unknown; maxSeq?: unknown; hasMore?: unknown }
  if (!Array.isArray(candidate.rows) || !Number.isFinite(candidate.maxSeq)) return false
  if (candidate.hasMore !== undefined && typeof candidate.hasMore !== 'boolean') return false
  return candidate.rows.every(isCachedRow)
}

function list<T>(items: readonly T[] | undefined, valid: (item: T) => boolean): boolean {
  return items === undefined || (Array.isArray(items) && items.every(item => item != null && valid(item)))
}

const string = (value: unknown): value is string => typeof value === 'string'
const image = (item: NonNullable<RenderMessage['images']>[number]): boolean =>
  string(item.attachmentId) && string(item.mediaType) && Number.isFinite(item.width) && Number.isFinite(item.height)

function isCachedRow(row: Partial<RenderMessage> | null): boolean {
  if (!row || !string(row.id) || !string(row.text) || typeof row.seq !== 'number' || !Number.isFinite(row.seq) || !Number.isFinite(row.time)
    || !row.kind || !['user', 'assistant', 'command', 'turn'].includes(row.kind)) return false
  return [row.requestId, row.reasoning, row.searchText, row.commandLine, row.toolSummary].every(value => value === undefined || string(value))
    && [row.turn, row.step, row.startSeq].every(value => value === undefined || Number.isFinite(value))
    && (row.historySeq === undefined || (Number.isSafeInteger(row.historySeq) && row.historySeq >= 0 && row.historySeq <= (row.startSeq ?? row.seq)))
    && list(row.stepSeqs, Number.isFinite) && list(row.stepTexts, string) && list(row.produced, string)
    && list(row.deliverables, item => string(item.path) && (item.description === undefined || string(item.description)))
    && list(row.images, image)
    && list(row.files, file => string(file.attachmentId) && string(file.name) && Number.isFinite(file.bytes))
    && list(row.flow, part => part.kind === 'tool' ? string(part.callId)
      : (part.kind === 'text' || part.kind === 'reasoning') && string(part.text))
    && (row.plan === undefined || (Array.isArray(row.plan?.items) && list(row.plan.items, item => string(item.content))))
    && list(row.tools, tool => string(tool.callId) && string(tool.name)
      && (tool.arguments === undefined || string(tool.arguments)) && (tool.output === undefined || string(tool.output))
      && list(tool.metaPaths, string) && list(tool.images, image)
      && (tool.view === undefined || (tool.view?.card === 'diff' && Array.isArray(tool.view.diffs)
        && list(tool.view.diffs, diff => string(diff.path) && string(diff.newText)
          && (diff.oldText === null || string(diff.oldText))))))
}
/** Drop every cached tail page (pairing eviction / re-pair on this device). */
export async function clearHistoryCache(sessionId?: string): Promise<void> {
  try {
    await palmStore('history', 'readwrite', store => {
      if (sessionId === undefined) store.clear()
      else store.delete(sessionId)
    })
  } catch {
    // non-fatal
  }
}
