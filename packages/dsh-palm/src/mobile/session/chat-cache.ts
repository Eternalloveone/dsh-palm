/**
 * 聊天页正文的**本地缓存**：刷新/重进时先画上次看到的内容。
 *
 * 为什么需要（用户原话，2026-11-01）："我的核心原则之一是让用户所见即所得，
 * 稳定可靠呈现每一项内容和配置。" 而当时的实际行为是：断网刷新聊天页，
 * 正文一个字都不剩，只有一句"无法连接到运行中的 DSH host。重试"。
 *
 * 设计取舍（都是踩过的坑）：
 *   · **只存最后一次渲染用的行**（不是整份历史）：进会话本来就是先看最后一屏，
 *     往里翻走的是网络分页，缓存帮不上也不该帮（存全量会撑爆 localStorage）。
 *   · **条数与字节双上限**：太长会把 localStorage 塞满，反过来影响草稿等更关键的键。
 *   · **TTL + LRU**：只保留最近访问过的若干个会话，旧的自动淘汰；过期的不再恢复
 *     （内容太旧会让人以为会话停在那儿了）。
 *   · **猜出来的卡不存**（`guessed`）：猜的卡内容可能不全，存下来下次会"内容对不上"。
 *   · 读出来的东西**一律当不可信数据**校验：字段类型不对、结构不认识的整条丢掉，
 *     宁可少一条，也不要把坏数据渲染成乱码。
 */

/** 一条缓存行就是渲染行本身（纯数据，可直接 JSON）。 */
export interface CachedRow {
  readonly id?: unknown
  readonly kind?: unknown
  [key: string]: unknown
}

// 字节裁剪的算法在 Cache 内核里（W4）——这条只是借用它的"丢头保尾 + 下限"。
import { fitByteBudget } from '../kernels/cache.ts'
import { beginSpan } from '../platform/perf.ts'
import { buildHash } from '../platform/build-info.ts'
import { ownedStorageKeys } from '../platform/storage.ts'
import { isArchivedSessionId } from './list-persist.ts'

const PREFIX = 'dsh-palm.chat-cache.v1.'
const INDEX_KEY = 'dsh-palm.chat-cache.v1.index' //gitleaks:allow（localStorage 键名，不是凭据；改名会丢用户设置）

/** 最多存多少行（最后一屏够用；太多了会挤爆 localStorage）。 */
export const CHAT_CACHE_MAX_ROWS = 80
/** 单条会话缓存的最大字节数。 */
export const CHAT_CACHE_MAX_BYTES = 220_000
/** 过期时间：7 天。 */
export const CHAT_CACHE_TTL_MS = 7 * 24 * 60 * 60_000
/** 最多保留多少个会话的缓存。 */
export const CHAT_CACHE_MAX_SESSIONS = 10

interface IndexEntry {
  readonly sessionId: string
  readonly at: number
}

function storage(): Storage | undefined {
  try {
    const candidate = globalThis.localStorage
    if (candidate === undefined || candidate === null) return undefined
    return candidate
  } catch {
    return undefined
  }
}

function readIndex(): IndexEntry[] {
  const store = storage()
  if (store === undefined) return []
  try {
    const raw = store.getItem(INDEX_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry): entry is IndexEntry => {
        if (typeof entry !== 'object' || entry === null) return false
        const record = entry as { sessionId?: unknown; at?: unknown }
        return typeof record.sessionId === 'string' && typeof record.at === 'number'
      })
      .slice(0, CHAT_CACHE_MAX_SESSIONS * 2)
  } catch {
    return []
  }
}

function writeIndex(entries: readonly IndexEntry[]): void {
  const store = storage()
  if (store === undefined) return
  try {
    store.setItem(INDEX_KEY, JSON.stringify(entries))
  } catch {
    // 配额满了：索引写不进去无所谓，正文缓存仍然可以按 key 直接读。
  }
}

function touchIndex(sessionId: string, at: number): void {
  const rest = readIndex().filter(entry => entry.sessionId !== sessionId)
  const next = [{ sessionId, at }, ...rest].slice(0, CHAT_CACHE_MAX_SESSIONS)
  // 超出配额的老会话：正文一起删掉，别留孤魂
  for (const dropped of rest.slice(CHAT_CACHE_MAX_SESSIONS - 1)) {
    const store = storage()
    try { store?.removeItem(PREFIX + dropped.sessionId) } catch { /* 忽略 */ }
  }
  writeIndex(next)
}

/** 存一页渲染行（调用方给的就是屏幕上正在显示的行）。 */
export function saveChatCache(sessionId: string, rows: readonly CachedRow[], now: number = Date.now()): void {
  const endSpan = beginSpan('cache:save')
  try {
    saveChatCacheInner(sessionId, rows, now)
  } finally {
    endSpan()
  }
}

function saveChatCacheInner(sessionId: string, rows: readonly CachedRow[], now: number): void {
  const store = storage()
  if (sessionId === '' || store === undefined || isArchivedSessionId(sessionId)) return
  // 猜出来的卡不存：内容可能不全，存了下次会"对不上"
  const stable: CachedRow[] = []
  for (let i = rows.length - 1; i >= 0 && stable.length < CHAT_CACHE_MAX_ROWS; i--) {
    const row = rows[i]!
    if (row.guessed !== true) stable.push(row)
  }
  if (stable.length === 0) return
  const build = buildHash()
  let payload = ''
  try {
    const kept = fitByteBudget(stable.reverse(), tail => {
      payload = JSON.stringify({ at: now, build, rows: tail })
      return payload
    }, CHAT_CACHE_MAX_BYTES, 8)
    if (!kept) return
  } catch {
    return
  }
  try {
    store.setItem(PREFIX + sessionId, payload)
    touchIndex(sessionId, now)
  } catch {
    // 配额满：把最旧的删掉再试一次，仍失败就放弃（缓存不是关键路径）
    const entries = readIndex()
    const oldest = entries[entries.length - 1]
    if (oldest !== undefined) {
      try { store.removeItem(PREFIX + oldest.sessionId) } catch { /* 忽略 */ }
      writeIndex(entries.slice(0, -1))
    }
    try {
      store.setItem(PREFIX + sessionId, payload)
      touchIndex(sessionId, now)
    } catch { /* 放弃 */ }
  }
}

/** 读一页缓存；过期、坏数据、不认识的行一律不要。 */
export function loadChatCache(sessionId: string, now: number = Date.now()): CachedRow[] {
  const store = storage()
  if (sessionId === '' || store === undefined || isArchivedSessionId(sessionId)) return []
  let raw: string | null = null
  try {
    raw = store.getItem(PREFIX + sessionId)
  } catch {
    return []
  }
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return []
    const { at, rows, build } = parsed as { at?: unknown; rows?: unknown; build?: unknown }
    // 构建戳不一致 = 这一屏是旧 bundle 存下的：直接丢弃，别再直通。
    // 没有构建信息的环境（单测 / 旧宿主）不校验，免得缓存整个失效。
    const served = buildHash()
    if (served !== undefined && build !== served) {
      try { store.removeItem(PREFIX + sessionId) } catch { /* 忽略 */ }
      return []
    }
    if (typeof at !== 'number' || !Number.isFinite(at) || now < at || now - at > CHAT_CACHE_TTL_MS) {
      try { store.removeItem(PREFIX + sessionId) } catch { /* 忽略 */ }
      return []
    }
    if (!Array.isArray(rows)) return []
    return rows
      .filter((row): row is CachedRow => typeof row === 'object' && row !== null && typeof (row as CachedRow).id === 'string' && typeof (row as CachedRow).kind === 'string')
      .slice(-CHAT_CACHE_MAX_ROWS)
  } catch {
    return []
  }
}

/**
 * 本地有没有**任何**可用的聊天缓存。
 *
 * 宿主连不上时，App 外壳据此决定"要不要仍然进主界面"：
 * 有缓存就进去看上次的内容（WYSIWYG），没有才退回到那句"无法连接"。
 */
export function hasAnyChatCache(now: number = Date.now()): boolean {
  const store = storage()
  if (store === undefined) return false
  return readIndex().some(entry => now >= entry.at && now - entry.at <= CHAT_CACHE_TTL_MS && loadChatCache(entry.sessionId, now).length > 0)
}

/** 清掉某条会话的缓存（会话被删/归档时用）。 */
export function dropChatCache(sessionId: string): void {
  const store = storage()
  if (store === undefined) return
  try { store.removeItem(PREFIX + sessionId) } catch { /* 忽略 */ }
  writeIndex(readIndex().filter(entry => entry.sessionId !== sessionId))
}

/** 清掉所有聊天缓存（"清缓存"按钮用）。 */
export function dropAllChatCaches(): void {
  const store = storage()
  if (store === undefined) return
  for (const key of ownedStorageKeys(store, [PREFIX], readIndex().map(entry => PREFIX + entry.sessionId))) {
    try { store.removeItem(key) } catch { /* 忽略 */ }
  }
  try { store.removeItem(INDEX_KEY) } catch { /* 忽略 */ }
}
