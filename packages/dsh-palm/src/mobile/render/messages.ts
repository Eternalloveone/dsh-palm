/**
 * Message fold: collapse a session event stream into a renderable, ordered
 * message list for the mobile surface.
 *
 * The mobile page is an independent, self-contained bundle, so this module has
 * no value imports: it re-declares a local `WireEvent` (a loose envelope with a
 * typed `type` and a wide `data`) and folds it into {@link RenderMessage} rows.
 * It is a pure, side-effect-free fold — callers hold the rendered list and feed
 * the next batch of events in to get the next list. Caller-supplied `existing`
 * messages are never mutated: every change builds a fresh message object.
 *
 * The data shapes follow the host session protocol (see the dsh session
 * `types.ts` / `surface.ts` and the llm `types.ts` sources the reference audit
 * read):
 *
 * - `user/message`      data = `{ id, role, content: ContentBlock[], source }`
 * - `assistant/message` data = `{ turn, step, message: { id, content }, usage? }`
 * - `assistant/chunk`   data = `{ turn, step, chunk: { type: 'text-delta' | 'reasoning-delta', text } }`
 * - `turn/start`        data = `{ turn }`
 * - `turn/end`          data = `{ turn, reason: { kind: 'error' | ... } }`
 * - `tool/call`         data = `{ turn, step, callId, name, arguments }`
 * - `session/end-seed`  empty data (skipped)
 *
 * Assistant content blocks (`text` vs `reasoning`) fold into two separate
 * fields — `text` and `reasoning` — so the surface can show reasoning behind
 * a collapsed disclosure instead of dumping it into the message body. Tool
 * calls accumulate ordered details (`tools`) in addition to the plain
 * `toolSummary` name list.
 *
 * The mobile message-level aliases `message/chunk`, `message/update` and
 * `message/delete` are also accepted (assumed shapes documented below).
 *
 * Design notes:
 * - Events are applied in ascending `seq` order.
 * - A `seq` watermark is derived from `existing` (the max already-rendered
 *   message seq). Events whose seq is already at or below the watermark are
 *   skipped, which makes re-applying the same batch idempotent without
 *   double-folding streamed chunk text.
 * - Create events additionally dedupe by message id, so a repeated
 *   `user/message` / `assistant/message` replaces in place instead of duplicating.
 * - A pending assistant message (alive while `assistant/chunk`-style deltas
 *   keep arriving, `pending: true`) is finalized by the matching
 *   `assistant/message` (same id or `(turn, step)`) or closed by `turn/end`.
 */

// 身份规则搬进 Identity 内核（W2-1）。这是本模块**唯一**的 import，且只依赖
// src/mobile 内部：不引入任何外部包，页面依旧是自洽的一坨。
import { normalizeTurnNumbers, rowKey as rowIdentity, type IdentifiableRow } from '../kernels/identity.ts'
// 投影层（W3-3）：正文/附件解析搬去 projections/content.ts，这里只转手。
import { isRecord, pickNumber, pickString } from '../projections/json.ts'
export { rowIdentity }

/** 入口补轮号：不可见的注入 user 行是透明的，不打断“沿用上一条助手行的 turn”。 */
export function normalizeTranscriptRows<T extends IdentifiableRow>(rows: readonly T[]): readonly T[] {
  return normalizeTurnNumbers(rows, row => isInvisibleUserRow(row as unknown as Pick<RenderMessage, 'kind' | 'sourceKind'>))
}

// 类型与 todo 折线搬进投影层（W3-3）：实现见 projections/types.ts 与 projections/todo.ts。
// 这里只转手，调用点全部保持原样；本模块内部也要用它们，所以先 import 再 export。
import type { FlowPart, RenderMessage, TodoItem, ToolCallInfo, ToolDiffView, TurnDeliverable, WireEvent } from '../projections/types.ts'
export type { RenderMessage, TodoItem, ToolCallInfo, ToolDiffView, TurnDeliverable, WireEvent }
import { foldTodoEvent, foldTodoSnapshot, latestTodoSnapshot, parseTodoList } from '../projections/todo.ts'
export { foldTodoEvent, foldTodoSnapshot, latestTodoSnapshot, parseTodoList }
import type { TodoSnapshot } from '../projections/todo.ts'
export type { TodoSnapshot }
/** Fallback message id for events without a stable wire id. */
function syntheticId(prefix: string, seq: number): string {
  return `${prefix}#${String(seq)}`
}

// 正文/附件解析搬进投影层（W3-3）：实现见 `projections/content.ts`，这里转手导出，
// 调用点（preview-cache、测试）保持原样；本模块内部也还要用，因此先 import 再 export。
import { filesFromContent, imagesFromContent, reasoningFromContent, textFromContent } from '../projections/content.ts'
import type { MessageFile, MessageImage } from '../projections/content.ts'
export { filesFromContent, imagesFromContent, reasoningFromContent, textFromContent }
export type { MessageFile, MessageImage }

/**
 * Ordered flow of an assistant message's content blocks: text runs and reasoning
 * blocks in author order. `assistant/message` carries the whole block list, and
 * this is the only place the interleaving survives a history reload —
 * `textFromContent` and `reasoningFromContent` each drop it by type.
 */
function flowFromContent(content: unknown): FlowPart[] {
  if (!Array.isArray(content)) return []
  const out: FlowPart[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    const type = block['type']
    if (type !== 'text' && type !== 'reasoning') continue
    const text = pickString(block['text'])
    if (text === undefined || text === '') continue
    out.push(type === 'reasoning' ? { kind: 'reasoning', text } : { kind: 'text', text })
  }
  return out
}

/**
 * Extract a text-chunk target from `assistant/chunk` or the mobile alias
 * `message/chunk`.
 *
 * - DSH shape: `data.chunk = { type: 'text-delta', text }` keyed by
 *   `(turn, step)`; the pending message is created/aggregated on the owning
 *   step and later finalized by the matching `assistant/message`.
 * - Mobile shape: `data.text` with an optional `messageId` binding the delta
 *   to a specific assistant message.
 *
 * Returns null for non-text chunk variants (usage / finish / block-start).
 */
function chunkTarget(data: unknown): { text: string; kind: 'text' | 'reasoning'; id?: string; turn?: number; step?: number } | null {
  if (!isRecord(data)) return null
  let text: string | undefined
  let kind: 'text' | 'reasoning' = 'text'
  let idValue: string | undefined
  let turn: number | undefined
  let step: number | undefined
  const chunk = data['chunk']
  if (isRecord(chunk)) {
    if (chunk['type'] !== 'text-delta' && chunk['type'] !== 'reasoning-delta') return null
    text = pickString(chunk['text'])
    kind = chunk['type'] === 'reasoning-delta' ? 'reasoning' : 'text'
    turn = pickNumber(data['turn'])
    step = pickNumber(data['step'])
    // The streaming envelope also carries the stable message id; honoring it
    // keeps the pending row on the SAME id the final message uses, so a search
    // hit indexed mid-stream (messageId) still matches the finalized row.
    idValue = pickString(data['messageId']) ?? pickString(data['id'])
  } else {
    text = pickString(data['text'])
    kind = pickString(data['kind']) === 'reasoning' ? 'reasoning' : 'text'
    idValue = pickString(data['messageId']) ?? pickString(data['id'])
    turn = pickNumber(data['turn'])
    step = pickNumber(data['step'])
  }
  if (text === undefined) return null
  const result: { text: string; kind: 'text' | 'reasoning'; id?: string; turn?: number; step?: number } = { text, kind }
  if (idValue !== undefined) result.id = idValue
  if (turn !== undefined) result.turn = turn
  if (step !== undefined) result.step = step
  return result
}

/** Mutable fold state; message objects are immutable and swapped on change. */
interface FoldState {
  messages: RenderMessage[]
  byId: Map<string, RenderMessage>
  /** Pending assistant message per `${turn}.${step}`, awaiting finalization. */
  pendingByTurnStep: Map<string, RenderMessage>
  /** Latest assistant message per `${turn}.${step}` (pending or finalized). */
  turnStepMessage: Map<string, RenderMessage>
  /** Owning turn per assistant message id (for turn/end targeting). */
  messageTurn: Map<string, number>
  /** Deduped tool names per assistant message id. */
  toolNames: Map<string, Set<string>>
  /** Highest seq folded so far; the replay/watermark gate. */
  maxSeq: number
  /** `turn/start` epoch ms per turn (the turn tail's duration anchor). */
  turnStarts: Map<number, number>
  /**
   * 本轮的最近一份计划（`todo/write` 折叠出来的快照）。
   *
   * 收工时挂到交付卡上：状态条在全完成时会淡出，计划得有地方看得到。
   */
  plan?: { turn: number | undefined; items: TodoItem[] }
  /**
   * 每轮的收工时刻（``turn/end`` 的时间）。往上翻页补进来的旧行来自切口之前那一页，
   * 那一页里没有这一轮的 turn/end，于是它们既没有用时也不带收工时间；只有记住这个，
   * 补进来的行才能和同一轮其它行一样收尾。
   */
  turnEnds: Map<number, number>
  /**
   * 宿主播给我们的「当前开着的那一轮」起点（`mobile.readChat` 的 page.turnStartAt、
   * `mobile.turnState` 的 turnStartAt）。
   *
   * 长回合的 turn/start 会落在折叠窗口之外：那时 `applyTurnEnd` 只能拿窗口里最早的
   * 一行当锚点，收工瞬间用时比真实值短一截（真机 8分39秒 的一轮，秒表一路数到
   * 8分37秒，收工后定格成 6分48秒）。宿主其实知道真起点，所以这里单独记一份，
   * 收工定格优先用它 —— 只对"当前最新一轮"生效，避免把旧回合的收工时刻算错。
   */
  openTurnStart?: number
  /**
   * 当前开着的轮号（`turn/start` 记、`turn/end` 清）。
   *
   * 实时流的某些事件不带 `turn`（流式分片、步骤文本）。不补的话这些行 `turn` 是
   * undefined，折叠时就认不出「和上一条同属一轮」，同一轮被画成两条过程条 ——
   * 等尾页/收工把轮号补齐后才合成一条。真机「一进会话多条过程条，过一会儿只剩一条」
   * 就是这么来的。
   */
  openTurn?: number
  /**
   * 这一轮当前第几步（最近一次见到 step 的编号）。
   *
   * 助手行的**金标准身份是 (turn, step)**。流式分片常常只带 turn 不带 step，身份就
   * 退化成 id —— 页面行、实时行、pending 行各一套 id，同一行于是变成好几条。
   * 轮号早就这样兜了（openTurn），步号必须同样兜，否则「同轮同文」只能靠事后去重。
   */
  openStep?: number
  /** Files declared by `deliverables/presented` per turn, deduped by path. */
  presented: Map<number, TurnDeliverable[]>
}

/**
 * 宿主折叠好的行里，工具调用不一定会带 diff 视图：那时手机上只剩一整块参数
 * JSON，红绿卡看起来就"消失"了。这里按事件流的同一套规则补一遍 —— 只在
 * view 缺席时补，宿主给了就以宿主的为准。
 * @param existing - 宿主或缓存交回来的行（可能没有工具行）。
 */
function seedDiffViews(existing: readonly RenderMessage[] | undefined): RenderMessage[] {
  if (existing === undefined) return []
  return existing.map(message => {
    if (message.kind !== 'assistant' || message.tools === undefined) return message
    let touched = false
    const tools = message.tools.map(tool => {
      if (tool.view !== undefined) return tool
      const view = diffViewFromArguments(tool.name, tool.arguments)
      if (view === undefined) return tool
      touched = true
      return { ...tool, view }
    })
    return touched ? { ...message, tools } : message
  })
}

function createState(existing: readonly RenderMessage[] | undefined, eventMaxSeq?: number): FoldState {
  const messages = seedDiffViews(existing)
  const state: FoldState = {
    messages,
    byId: new Map(),
    pendingByTurnStep: new Map(),
    turnStepMessage: new Map(),
    messageTurn: new Map(),
    toolNames: new Map(),
    turnStarts: new Map(),
    turnEnds: new Map(),
    presented: new Map(),
    // An explicit event watermark wins over the row-derived one: rows only
    // carry message-level seqs, and events like turn/end never bump a row's
    // seq, so a window restored from host-folded rows must know the true
    // event watermark or a replay of those events would re-apply below it.
    maxSeq: eventMaxSeq ?? -1,
  }
  for (const message of messages) {
    if (message.seq > state.maxSeq) state.maxSeq = message.seq
    state.byId.set(message.id, message)
    if (message.kind !== 'assistant') continue
    // Rebuild the (turn, step) and turn index maps lost when `existing` was
    // handed back to us as plain rows. Settled rows are indexed too: a
    // late chunk or tool/call for that step (authoritative rewrite) must
    // bind to the existing row instead of creating a duplicate. The row's
    // own turn/step fields are the primary key source — a finalized row
    // carries a wire id (e.g. "a-0") from which the synthetic format
    // ("assistant,0.0#4") cannot be recovered, and without this index a
    // live chunk for the same (turn, step) would mint a NEW row instead of
    // appending to the settled one (chat-window restores folders from
    // host-folded rows, which is exactly this path).
    const decoded = decodePendingTurnStep(message.id)
    const key = tsKey(message.turn, message.step) ?? (decoded === undefined ? undefined : tsKey(decoded.turn, decoded.step))
    if (key !== undefined) {
      state.turnStepMessage.set(key, message)
      if (message.pending === true) state.pendingByTurnStep.set(key, message)
    }
    if (message.turn !== undefined) state.messageTurn.set(message.id, message.turn)
    else if (decoded !== undefined) state.messageTurn.set(message.id, decoded.turn)
    // Rebuild the tool-name dedup set from the row's tool calls: a later
    // tool/call for this step must not re-append a name the summary already
    // shows (refillGap/prepend hand `existing` back as plain rows, so the
    // live map is lost and the summary would truncate to the new name).
    if (message.tools !== undefined && message.tools.length > 0) {
      state.toolNames.set(message.id, new Set(message.tools.map(tool => tool.name)))
    }
  }
  return state
}

function tsKey(turn: number | undefined, step: number | undefined): string | undefined {
  return turn === undefined || step === undefined ? undefined : `${turn}.${step}`
}

/** 「这一轮、步号未知」的桶键标记。 */
const UNKNOWN_STEP = '*'

/**
 * 分片/最终消息该落进哪一行：先按 (turn, step)，再退回「本轮未知步」桶。
 *
 * 这是「同一轮画成两张过程卡」的根：分片只带 turn、不带 step 时旧代码 key 是 undefined，
 * 于是**每一片都新建一行**（各一个 synthetic id），屏幕上两张卡、都 pending、都顶秒表。
 */
function lookupKeys(turn: number | undefined, step: number | undefined): string[] {
  const exact = tsKey(turn, step)
  const bucket = turn === undefined ? undefined : `${turn}.${UNKNOWN_STEP}`
  if (exact !== undefined && bucket !== undefined) return [exact, bucket]
  if (exact !== undefined) return [exact]
  return bucket === undefined ? [] : [bucket]
}

/**
 * Recover the `(turn, step)` a pending assistant message was created under from
 * its synthetic id (`assistant,<turn>.<step>#<seq>`), so an incremental fold
 * over an `existing` list can re-attach index maps that were lost across calls.
 */
function decodePendingTurnStep(id: string): { turn: number; step: number } | undefined {
  if (!id.startsWith('assistant,')) return undefined
  const rest = id.slice('assistant,'.length)
  const hash = rest.indexOf('#')
  const tsPart = hash === -1 ? rest : rest.slice(0, hash)
  const dot = tsPart.indexOf('.')
  if (dot <= 0 || dot === tsPart.length - 1) return undefined
  const turn = Number(tsPart.slice(0, dot))
  const step = Number(tsPart.slice(dot + 1))
  if (!Number.isInteger(turn) || !Number.isInteger(step)) return undefined
  return { turn, step }
}

/**
 * Swap in a replacement message object at the old message's position and
 * re-index it. Immutable: `next` is a fresh object; the old one is untouched.
 */
function replaceMessage(state: FoldState, oldMessage: RenderMessage, next: RenderMessage): void {
  let index = state.messages.indexOf(oldMessage)
  if (index === -1) {
    // The (turn, step) index can outlive the row OBJECT it points at: an
    // earlier rewrite swapped that object for a fresh one. Dropping the
    // rewrite here is what silently swallowed a step's later tool calls
    // (the row was still indexed, so every following call bound to the
    // orphan and its update vanished). Land it on the row that actually
    // carries the replaced row's id, else on the same turn's last
    // assistant row, else append: an update is never thrown away.
    index = state.messages.findIndex(message => message.id === oldMessage.id)
    if (index === -1 && oldMessage.turn !== undefined) {
      for (let i = state.messages.length - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i]
        if (candidate !== undefined && candidate.kind === 'assistant' && candidate.turn === oldMessage.turn) {
          index = i
          break
        }
      }
    }
  }
  if (index === -1) state.messages.push(next)
  else state.messages[index] = next
  state.byId.delete(oldMessage.id)
  state.byId.set(next.id, next)
}

/** Bundle the maps keyed per `(turn, step)` over to a newly swapped message. */
function retargetTurnStep(state: FoldState, key: string | undefined, oldMessage: RenderMessage, next: RenderMessage): void {
  if (key === undefined) return
  if (state.pendingByTurnStep.get(key) === oldMessage) state.pendingByTurnStep.set(key, next)
  if (state.turnStepMessage.get(key) === oldMessage) state.turnStepMessage.set(key, next)
}

/**
 * The (turn, step) index key a row was created under. The row's own fields
 * are the primary source — an `assistant/message` row carries the host's
 * authoritative message id (a uuid), from which the synthetic
 * "assistant,<turn>.<step>#<seq>" format cannot be recovered. The id decode
 * stays as the fallback for rows folded before the fields existed.
 */
function turnStepKeyOf(message: RenderMessage): string | undefined {
  const fromRow = tsKey(message.turn, message.step)
  if (fromRow !== undefined) return fromRow
  const decoded = decodePendingTurnStep(message.id)
  return decoded === undefined ? undefined : tsKey(decoded.turn, decoded.step)
}

/** Fold one event into the working state. Assumes the event passes the watermark. */
function applyEvent(state: FoldState, event: WireEvent): void {
  if (event.seq > state.maxSeq) state.maxSeq = event.seq
  switch (event.type) {
    case 'user/message':
      applyUserMessage(state, event)
      break
    case 'assistant/message':
      applyAssistantMessage(state, event)
      break
    case 'assistant/chunk':
    case 'message/chunk':
      applyChunk(state, event)
      break
    case 'message/update':
      applyUpdate(state, event)
      break
    case 'message/delete':
      applyDelete(state, event)
      break
    case 'turn/end':
      applyTurnEnd(state, event)
      break
    case 'tool/call':
      applyToolCall(state, event)
      break
    case 'tool/result':
      applyToolResult(state, event)
      break
    case 'turn/start':
      applyTurnStart(state, event)
      // 新一轮开始：计划从头记（上一轮那份已经挂在上轮的交付卡上了）。
      state.plan = undefined
      break
    case 'todo/write': {
      const items = parseTodoList(event.data)
      if (items !== undefined) {
        // 挂给收工时那张交付卡：状态条在全完成时会收起，计划得留个入口。
        state.plan = { turn: newestAssistantTurn(state), items }
      }
      break
    }
    case 'deliverables/presented':
      applyPresented(state, event)
      break
    case 'command/run':
      applyCommandRun(state, event)
      break
    case 'command/done':
      applyCommandDone(state, event)
      break
    // turn/start, request/context, session/end-seed, and every other/unknown
    // type render nothing.
    default:
      break
  }
}

function applyUserMessage(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const id = pickString(data['id']) ?? syntheticId('user', event.seq)
  const text = textFromContent(data['content'])
  const images = imagesFromContent(data['content'])
  const files = filesFromContent(data['content'])
  const source = isRecord(data['source']) ? data['source'] : {}
  const sourceKind = pickString(source['kind'])
  const existing = state.byId.get(id)
  if (existing !== undefined) {
    // Idempotent replace (replayed events update in place, never duplicate).
    replaceMessage(state, existing, {
      ...existing,
      ...(sourceKind !== undefined ? { sourceKind } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
      text,
      seq: event.seq,
      time: event.time,
    })
    return
  }
  /*
   * 2026-11-12 试过给用户行也填 `turn`（想让用户命中也有结构坐标），**必须撤销**：
   * `turn` 是折叠分组的键，用户行一旦带上 turn 就会被卷进同一轮的过程条里，
   * goal 条等卡片随之不渲染（ChatView 3 条 goal 测试立刻红）。
   *
   * 用户命中的定位靠 `messageId`（wire id 稳定）已经够；缺坐标只影响
   * 「行被跨页合并后 messageId 对不上」这一种情况，而合并发生在 assistant 侧。
   */
  const message: RenderMessage = {
    id,
    kind: 'user',
    text,
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(sourceKind !== undefined ? { sourceKind } : {}),
    seq: event.seq,
    time: event.time,
  }
  state.messages.push(message)
  state.byId.set(id, message)
}

function applyAssistantMessage(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const messageData = isRecord(data['message']) ? data['message'] : data
  const id = pickString(messageData['id']) ?? pickString(data['id']) ?? syntheticId('assistant', event.seq)
  // 分片不带 turn 时跟着当前这一轮走：不然这一行没有轮号，折叠认不出它和上一条同行，
  // 同一轮会被画成两条过程条（真机「多条 → 过一会儿只剩一条」）。
  const turn = pickNumber(data['turn']) ?? state.openTurn
  const explicitStep = pickNumber(data['step'])
  if (explicitStep !== undefined) state.openStep = explicitStep
  const step = explicitStep ?? state.openStep
  const finalText = textFromContent(messageData['content'])
  const finalReasoning = reasoningFromContent(messageData['content'])
  const key = tsKey(turn, step)
  const usage = usageFromData(data)

  // Finalize the matching assistant message (by id, or by turn/step for the
  // streaming partial that chunks built before the final event arrived).
  let target = state.byId.get(id)
  if (target === undefined) {
    // 最终消息带 step、而流式那一行落在「未知步」桶里：两个键都找一遍再决定新建。
    for (const candidate of lookupKeys(turn, step)) {
      const found = state.pendingByTurnStep.get(candidate)
      if (found !== undefined) { target = found; break }
    }
  }

  if (target !== undefined) {
    const next: RenderMessage = {
      ...target,
      // KEEP the streaming partial's id when it already carries a real event
      // id (chunk with a uuid): a search hit is indexed while the newest
      // message is still streaming, so its messageId is that pending row's id;
      // swapping to a DIFFERENT final event id here would make the messageId no
      // longer match the rendered row and the locate would fall back to a query
      // match, landing mid-history. Only the fallback synthetic id (`prefix#seq`,
      // i.e. test/edge chunks without a wire id) yields to the final id.
      id: target.id.includes('#') ? id : target.id,
      text: finalText,
      // The final content block list is authoritative; an adapter that omits
      // reasoning from the final message keeps the streamed reasoning text.
      ...(finalReasoning !== '' ? { reasoning: finalReasoning } : {}),
      // The final text is authoritative: equal to the chunk accumulation it
      // keeps the interleaved flow; different, it collapses to one text run.
      flow: finalizeFlow(target.flow, target.text, finalText, event.seq),
      ...(usage !== undefined ? { usage } : {}),
      seq: event.seq,
      time: event.time,
      pending: false,
      ...(step !== undefined ? { step } : {}),
    }
    replaceMessage(state, target, next)
    retargetTurnStep(state, key, target, next)
    if (turn !== undefined) state.messageTurn.set(next.id, turn)
    // The id only changes on the synthetic→real swap above (see the `id` field),
    // so the per-message indexes (tool-name dedup set, turn map) must follow it;
    // the retained-id path needs no migration and skips this block.
    if (target.id !== next.id) {
      const names = state.toolNames.get(target.id)
      if (names !== undefined) {
        state.toolNames.delete(target.id)
        state.toolNames.set(next.id, names)
      }
      state.messageTurn.delete(target.id)
      if (key !== undefined) state.pendingByTurnStep.delete(key)
    }
    return
  }

  // History carries the whole content block list: walking it in order is what
  // keeps thinking and text interleaved after a reload (live rows already have
  // their positioned flow from the chunks).
  const contentFlow = flowFromContent(messageData['content'])
  const message: RenderMessage = {
    id,
    kind: 'assistant',
    text: finalText,
    ...(contentFlow.length > 0 ? { flow: contentFlow } : (finalText !== '' ? { flow: [{ kind: 'text', text: finalText }] } : {})),
    ...(finalReasoning !== '' ? { reasoning: finalReasoning } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(turn !== undefined ? { turn } : {}),
    // The replace branch above stamps `step` too: without it here, the
    // (turn, step) index key of a host-uuid row cannot be recovered from
    // the id, so the first tool/result orphans the row and every later
    // tool/call of the same step is dropped (the real-machine "1 步" lie).
    ...(step !== undefined ? { step } : {}),
    seq: event.seq,
    time: event.time,
  }
  state.messages.push(message)
  state.byId.set(id, message)
  if (key !== undefined) {
    state.pendingByTurnStep.delete(key)
    state.turnStepMessage.set(key, message)
  }
  if (turn !== undefined) state.messageTurn.set(id, turn)
  // Turns run sequentially: once a turn finalizes, older turns can no longer
  // stream chunks. Drop their (turn, step) index entries so long sessions do
  // not accumulate one entry per finalized message (the current turn's entry
  // stays for late chunks targeting the same (turn, step)).
  if (turn !== undefined && state.turnStepMessage.size > 1) {
    for (const [oldKey, candidate] of state.turnStepMessage) {
      if (candidate === message) continue
      const oldTurn = Number(oldKey.slice(0, oldKey.indexOf('.')))
      if (Number.isInteger(oldTurn) && oldTurn < turn) state.turnStepMessage.delete(oldKey)
    }
  }
}

/**
 * Extract token usage from an assistant event payload. Only attaches when the
 * wire carries finite `inputTokens` AND `outputTokens`; the cache fields are
 * included only for finite numbers.
 */
function usageFromData(data: Record<string, unknown>): { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined {
  const usageData = data['usage']
  if (!isRecord(usageData)) return undefined
  const inputTokens = pickNumber(usageData['inputTokens'])
  const outputTokens = pickNumber(usageData['outputTokens'])
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } = { inputTokens, outputTokens }
  const cacheReadTokens = pickNumber(usageData['cacheReadTokens'])
  const cacheWriteTokens = pickNumber(usageData['cacheWriteTokens'])
  if (cacheReadTokens !== undefined) usage.cacheReadTokens = cacheReadTokens
  if (cacheWriteTokens !== undefined) usage.cacheWriteTokens = cacheWriteTokens
  return usage
}

/** Append a text run to the flow, merging into a trailing text part. */
function appendTextFlow(flow: ReadonlyArray<FlowPart> | undefined, text: string, seq?: number): ReadonlyArray<FlowPart> {
  if (flow === undefined || flow.length === 0) return [{ kind: 'text', text, ...(seq !== undefined ? { seq } : {}) }]
  const last = flow[flow.length - 1]
  if (last.kind === 'text' && (seq === undefined || last.seq === undefined || last.seq === seq)) {
    return [...flow.slice(0, -1), { kind: 'text', text: last.text + text, ...(last.seq !== undefined || seq !== undefined ? { seq: last.seq ?? seq } : {}) }]
  }
  return [...flow, { kind: 'text', text, ...(seq !== undefined ? { seq } : {}) }]
}

/**
 * Append a reasoning run to the flow, merging into a trailing reasoning part.
 * The part carries no seq of its own: reasoning chunks change seq on every
 * token, and a per-chunk seq would break the merge (the merged run's position
 * is already implied by the array order).
 */
function appendReasoningFlow(flow: ReadonlyArray<FlowPart> | undefined, text: string): ReadonlyArray<FlowPart> {
  if (flow === undefined || flow.length === 0) return [{ kind: 'reasoning', text }]
  const last = flow[flow.length - 1]
  if (last !== undefined && last.kind === 'reasoning') {
    return [...flow.slice(0, -1), { kind: 'reasoning', text: last.text + text, ...(last.seq !== undefined ? { seq: last.seq } : {}) }]
  }
  return [...flow, { kind: 'reasoning', text }]
}

/** Append a tool call to the flow (by callId). */
function appendToolFlow(flow: ReadonlyArray<FlowPart> | undefined, callId: string): ReadonlyArray<FlowPart> {
  return [...(flow ?? []), { kind: 'tool', callId }]
}

/**
 * The final text is authoritative: when it differs from the accumulated chunk
 * text, every text run collapses into ONE trailing run of the final text while
 * the reasoning and tool parts survive at their own positions (a tool call is an
 * independent event — a text rewrite must not drop it, and the answer belongs
 * AFTER the steps that produced it). Otherwise the interleaved flow is kept.
 */
function finalizeFlow(flow: ReadonlyArray<FlowPart> | undefined, accumulated: string, finalText: string, seq: number): ReadonlyArray<FlowPart> {
  if (finalText === accumulated) return flow ?? []
  const steps = (flow ?? []).filter(part => part.kind !== 'text')
  return finalText === '' ? steps : [...steps, { kind: 'text', text: finalText, seq }]
}

/** Merge two "使用 A / B" summaries by tool name (deduped, order preserved). */
function mergeToolSummary(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const names = new Set<string>()
  for (const summary of [a, b]) {
    for (const name of summary.replace(/^使用\s*/, '').split(' / ')) {
      const trimmed = name.trim()
      if (trimmed !== '' && trimmed !== 'undefined') names.add(trimmed)
    }
  }
  return names.size === 0 ? undefined : `使用 ${[...names].join(' / ')}`
}

/** Add a row seq only to legacy flows that have no explicit part seq. */
function flowWithSeq(flow: ReadonlyArray<FlowPart> | undefined, seq: number): ReadonlyArray<FlowPart> | undefined {
  if (flow === undefined || flow.some(part => part.kind !== 'tool' && part.seq !== undefined)) return flow
  return flow.map(part => part.kind === 'tool' ? part : { ...part, seq })
}

/** Concatenate two flows, merging adjacent text runs on a blank line. */function mergeFlows(a: ReadonlyArray<FlowPart> | undefined, b: ReadonlyArray<FlowPart> | undefined): ReadonlyArray<FlowPart> {
  if (a === undefined) return b ?? []
  if (b === undefined) return a
  const out = [...a]
  const first = b[0]
  if (first !== undefined && first.kind === 'text') {
    const last = out[out.length - 1]
    // Keep distinct step seqs as distinct text parts. The process group's
    // expanded body exposes one data-step-seq anchor per text part; merging
    // here would make the later step's search result impossible to locate.
    if (last !== undefined && last.kind === 'text' && (last.seq === undefined || first.seq === undefined || last.seq === first.seq)) {
      out[out.length - 1] = { kind: 'text', text: last.text + (last.text !== '' && first.text !== '' ? '\n\n' : '') + first.text, ...(last.seq !== undefined || first.seq !== undefined ? { seq: last.seq ?? first.seq } : {}) }
      return [...out, ...b.slice(1)]
    }
  }
  return [...out, ...b]
}

/**
 * The owning turn's clock, folded onto a row: `turn` always rides along, and
 * `turnStartAt` is attached as soon as the turn's `turn/start` has been seen so
 * a running process head can tick without any surface-side bookkeeping.
 */
function turnStamp(state: FoldState, turn: number | undefined): { turn?: number; turnStartAt?: number } {
  if (turn === undefined) return {}
  // 窗口里没有这一轮的 turn/start 时，宿主种进来的外部锚点（openTurnStart）就是它；
  // 只认窗口里最新的那一轮 —— 更早的轮次有它自己的 turn/start 或干脆不该有锚点。
  const newest = newestAssistantTurn(state)
  const startedAt = state.turnStarts.get(turn)
    ?? (newest === undefined || turn >= newest ? state.openTurnStart : undefined)
  return { turn, ...(startedAt !== undefined ? { turnStartAt: startedAt } : {}) }
}

function applyChunk(state: FoldState, event: WireEvent): void {
  const target = chunkTarget(event.data)
  if (target === null) return
  // 缺 turn/step 时跟着「当前这一轮」走，并且落进「未知步」桶：同一轮的所有无步分片
  // 因此合成一行，而不是每片新建一行。
  const turn = target.turn ?? state.openTurn
  const step = target.step ?? state.openStep
  const keys = lookupKeys(turn, step)
  const key = keys[0]
  const findRow = (): RenderMessage | undefined => {
    for (const candidate of keys) {
      const found = state.pendingByTurnStep.get(candidate) ?? state.turnStepMessage.get(candidate)
      if (found !== undefined) return found
    }
    return undefined
  }
  let message: RenderMessage | undefined
  if (target.id !== undefined) {
    message = state.byId.get(target.id)
    // A tool/call-created placeholder may predate this chunk's authoritative
    // message id: bind by (turn, step) too, so the chunk appends to the same
    // row (absorbing the placeholder's tools) instead of orphaning it.
    if (message === undefined) message = findRow()
  } else {
    message = findRow()
  }

  if (message !== undefined && message.kind === 'assistant') {
    const next: RenderMessage = target.kind === 'reasoning'
      ? { ...message, reasoning: (message.reasoning ?? '') + target.text, seq: event.seq, time: event.time, flow: appendReasoningFlow(message.flow, target.text) }
      : { ...message, text: message.text + target.text, seq: event.seq, time: event.time, flow: appendTextFlow(message.flow, target.text) }
    replaceMessage(state, message, next)
    retargetTurnStep(state, key, message, next)
    return
  }

  const id = target.id
    ?? (key !== undefined ? syntheticId(`assistant,${key}`, event.seq) : syntheticId('assistant', event.seq))
  const created: RenderMessage = target.kind === 'reasoning'
    ? { id, kind: 'assistant', text: '', reasoning: target.text, seq: event.seq, time: event.time, firstSeenAt: event.time, pending: true, flow: [{ kind: 'reasoning', text: target.text }], ...turnStamp(state, turn), ...(step !== undefined ? { step } : {}) }
    : { id, kind: 'assistant', text: target.text, seq: event.seq, time: event.time, firstSeenAt: event.time, pending: true, flow: [{ kind: 'text', text: target.text, seq: event.seq }], ...turnStamp(state, turn), ...(step !== undefined ? { step } : {}) }
  state.messages.push(created)
  state.byId.set(id, created)
  if (key !== undefined) {
    state.pendingByTurnStep.set(key, created)
    state.turnStepMessage.set(key, created)
  }
  if (target.turn !== undefined) state.messageTurn.set(id, target.turn)
}

function findByIdOrSeq(state: FoldState, event: WireEvent): RenderMessage | undefined {
  const data = isRecord(event.data) ? event.data : {}
  const id = pickString(data['id'])
  if (id !== undefined) {
    const byId = state.byId.get(id)
    if (byId !== undefined) return byId
  }
  const seq = pickNumber(data['seq'] ?? data['messageSeq'])
  if (seq !== undefined) {
    return state.messages.find(message => message.seq === seq)
  }
  return undefined
}

function applyUpdate(state: FoldState, event: WireEvent): void {
  const message = findByIdOrSeq(state, event)
  if (message === undefined) return
  const data = isRecord(event.data) ? event.data : {}
  const text = pickString(data['text'])
  const next: RenderMessage = {
    ...message,
    ...(text !== undefined ? { text } : {}),
    seq: event.seq,
    time: event.time,
  }
  replaceMessage(state, message, next)
  // Keep the (turn, step) index on the fresh row: a late chunk for the same
  // step must find it, not the replaced (orphaned) object.
  retargetTurnStep(state, turnStepKeyOf(message), message, next)
}

function removeMessage(state: FoldState, message: RenderMessage): void {
  const index = state.messages.indexOf(message)
  if (index !== -1) state.messages.splice(index, 1)
  state.byId.delete(message.id)
  state.messageTurn.delete(message.id)
  state.toolNames.delete(message.id)
  for (const [key, candidate] of state.turnStepMessage) {
    if (candidate === message) state.turnStepMessage.delete(key)
  }
  for (const [key, candidate] of state.pendingByTurnStep) {
    if (candidate === message) state.pendingByTurnStep.delete(key)
  }
}

function applyDelete(state: FoldState, event: WireEvent): void {
  const message = findByIdOrSeq(state, event)
  if (message === undefined) return
  removeMessage(state, message)
}

function applyToolCall(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const name = pickString(data['name'])
  if (name === undefined) return
  const turn = pickNumber(data['turn'])
  const step = pickNumber(data['step'])
  const key = tsKey(turn, step)

  let target = key === undefined ? undefined : state.turnStepMessage.get(key)
  if (target === undefined && key !== undefined) {
    // The owning step is KNOWN but its row does not exist yet (the call
    // arrived ahead of its chunks): create a pending placeholder for exactly
    // that step. A same-turn scan below would otherwise bind the call to the
    // PREVIOUS step's row, mis-attributing the tool and its flow position.
    // The later chunk/assistant/message for the same (turn,step) merges in.
    const id = syntheticId(`assistant,${key}`, event.seq)
    const placeholder: RenderMessage = {
      id,
      kind: 'assistant',
      text: '',
      seq: event.seq,
      time: event.time,
      firstSeenAt: event.time,
      pending: true,
      turn,
      step,
    }
    state.messages.push(placeholder)
    state.byId.set(id, placeholder)
    state.turnStepMessage.set(key, placeholder)
    state.pendingByTurnStep.set(key, placeholder)
    if (turn !== undefined) state.messageTurn.set(id, turn)
    target = placeholder
  }
  if (target === undefined && turn !== undefined) {
    // No (turn, step) key on the wire: scan the turn's rows as a fallback
    // (can be the previous step while a multi-step turn streams).
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const candidate = state.messages[i]
      if (candidate !== undefined && candidate.kind === 'assistant' && state.messageTurn.get(candidate.id) === turn) {
        target = candidate
        break
      }
    }
  }
  if (target === undefined && turn === undefined) {
    // No turn context (adapter omitted it): fall back to the last assistant
    // row. With a turn number, an unattached call must NOT ride a previous
    // turn's row — the owning step's chunk/assistant/message will create its
    // own row shortly and this call binds there via the (turn,step) index.
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const candidate = state.messages[i]
      if (candidate !== undefined && candidate.kind === 'assistant') {
        target = candidate
        break
      }
    }
  }
  if (target === undefined) return

  const names = state.toolNames.get(target.id) ?? new Set<string>()
  const isNewName = !names.has(name)
  if (isNewName) {
    names.add(name)
    state.toolNames.set(target.id, names)
  }
  const callId = pickString(data['callId']) ?? `${name}#${String(event.seq)}`
  const args = pickString(data['arguments'])
  const view = diffViewOf(event.view) ?? diffViewFromArguments(name, args)
  const tools = target.tools ?? []
  const existingIndex = tools.findIndex(tool => tool.callId === callId)
  const isNewCall = existingIndex === -1
  const nextTools: ToolCallInfo[] = isNewCall
    ? [...tools, { callId, name, state: 'running', startedAt: event.time, ...(args !== undefined ? { arguments: args } : {}), ...(view !== undefined ? { view } : {}) }]
    : tools.map((tool, index) => index === existingIndex
      ? { ...tool, ...(args !== undefined ? { arguments: args } : {}), ...(view !== undefined ? { view } : {}) }
      : tool)
  const next: RenderMessage = {
    ...target,
    ...(isNewName ? { toolSummary: `使用 ${[...names].join(' / ')}` } : {}),
    ...(isNewCall || args !== undefined ? { tools: nextTools } : {}),
    ...(isNewCall ? { flow: appendToolFlow(target.flow, callId) } : {}),
    seq: event.seq,
    time: event.time,
  }
  replaceMessage(state, target, next)
  retargetTurnStep(state, key, target, next)
}

/**
 * 工具输出正文（详情面板里「输出」那一段）。
 *
 * `tool/result` 的内容可能是字符串、文字块数组或 `{ text }` 单块。以前 fold 阶段
 * 直接丢掉，手机端就只能看到"跑了什么"，看不到"印出了什么"（2026-11-10 用户要求补
 * 详情面板）。这里截断到 200 行 / 20000 字符：面板可以滚，但整份日志不该进内存。
 */
function outputTextOf(content: unknown): string | undefined {
  const raw = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
        .map(block => (typeof block === 'string' ? block : isRecord(block) ? pickString(block['text']) ?? '' : ''))
        .filter(text => text !== '')
        .join('\n')
      : isRecord(content)
        ? pickString(content['text']) ?? ''
        : ''
  const text = raw.trim()
  if (text === '') return undefined
  const lines = text.split('\n')
  const clipped = lines.length > 200 ? `${lines.slice(0, 200).join('\n')}\n…` : text
  return clipped.length > 20_000 ? `${clipped.slice(0, 20_000)}…` : clipped
}

/**
 * Attach the result-time presentation view from `tool/result` (data =
 * `{ turn, step, message: { source: { callId } } }`), replacing the
 * call-time view on the matching tool entry — the applied hunk diff wins
 * over the args-derived call diff (desktop parity).
 */
function applyToolResult(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const message = isRecord(data['message']) ? data['message'] : {}
  const source = isRecord(message['source']) ? message['source'] : {}
  const callId = pickString(source['callId'])
  if (callId === undefined) return
  const view = diffViewOf(event.view)
  // The result's meta is the authoritative "these files changed" record — the
  // page may keep the tool NAME but drop the arguments, and a turn can change
  // files through any tool. Keep it on the call so the report card survives.
  const meta = isRecord(data['meta']) ? data['meta'] : undefined
  // The result settles the row's state even when it carries no diff view (a
  // read/search/terminal result): the timeline's dot must stop spinning.
  const settled: ToolCallInfo['state'] = message['isError'] === true || message['error'] !== undefined ? 'error' : 'ok'
  // 工具产出的图片（截图、read 到的 png）：以前整块丢掉，过程条里就永远没有图。
  const images = imagesFromContent(message['content'])
  // 输出正文（桌面端详情面板能看到「这条命令印了什么」；手机端以前在 fold 阶段就丢了）。
  const output = outputTextOf(message['content']) ?? outputTextOf(data['output'])
  for (const row of state.messages) {
    if (row.kind !== 'assistant' || row.tools === undefined) continue
    const index = row.tools.findIndex(tool => tool.callId === callId)
    if (index === -1) continue
    const nextTools = row.tools.map((tool, i) => i === index
      ? {
          ...tool,
          state: settled,
          endedAt: event.time,
          ...(output === undefined ? {} : { output }),
          ...(images.length === 0 ? {} : { images }),
          ...(view !== undefined ? { view } : {}),
          ...(meta === undefined ? {} : (() => {
            const paths = metaPathsOf(tool.name, meta)
            return paths.length > 0 ? { metaPaths: paths } : {}
          })()),
        }
      : tool)
    const next: RenderMessage = { ...row, tools: nextTools, seq: event.seq, time: event.time }
    replaceMessage(state, row, next)
    // The diff lands while the step may still be streaming: keep the index on
    // the fresh row or the following chunks bind to the orphaned object.
    retargetTurnStep(state, turnStepKeyOf(row), row, next)
    return
  }
}

/**
 * Extract the diff-card view from a `{ for: 'call'|'result', view }`
 * presentation envelope (the host's ToolEventView shape). Anything else —
 * terminal/search/read cards, malformed payloads — resolves to undefined so
 * the surface keeps the raw-arguments fallback.
 */
function diffViewOf(envelope: unknown): ToolDiffView | undefined {
  if (!isRecord(envelope)) return undefined
  const view = envelope['view']
  if (!isRecord(view) || view['card'] !== 'diff') return undefined
  const rawDiffs = view['diffs']
  if (!Array.isArray(rawDiffs)) return undefined
  const diffs: Array<{ path: string; oldText: string | null; newText: string }> = []
  for (const raw of rawDiffs) {
    if (!isRecord(raw)) return undefined
    const path = pickString(raw['path'])
    const newText = pickString(raw['newText'])
    if (path === undefined || newText === undefined) return undefined
    const oldText = raw['oldText']
    diffs.push({ path, oldText: typeof oldText === 'string' ? oldText : null, newText })
  }
  const title = pickString(view['title'])
  return { card: 'diff', ...(title !== undefined ? { title } : {}), diffs }
}


/**
 * 宿主没给 diff 视图时，用工具参数自己拼一个。
 *
 * `edit` 的参数本来就是一对 old_string / new_string，`write` 是整段新内容，
 * 足够画出红绿 —— 比把原始 JSON 摊在屏幕上强得多。别的工具不猜：参数格式
 * 各家不同，猜错了不如老实显示原文。
 *
 * 只在 `event.view` 缺席时兜底：宿主给了就以宿主的为准（那是按已应用的
 * hunk 算出来的，比参数更准）。
 * @param name - 工具名。
 * @param raw - 事件的 arguments 原串（JSON）。
 */
function diffViewFromArguments(name: string, raw: string | undefined): ToolDiffView | undefined {
  if (raw === undefined || raw === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const path = pickString(parsed['file_path']) ?? pickString(parsed['path']) ?? pickString(parsed['filePath'])
    ?? pickString(parsed['file']) ?? pickString(parsed['filename']) ?? pickString(parsed['target'])
  const newText = pickString(parsed['new_string']) ?? pickString(parsed['content']) ?? pickString(parsed['newText'])
  if (path === undefined || newText === undefined) return undefined
  const oldText = pickString(parsed['old_string']) ?? pickString(parsed['oldText']) ?? null
  return { card: 'diff', title: name, diffs: [{ path, oldText, newText }] }
}
/**
 * Command card from `command/run` (data = `{ commandId, name, args?, source }`).
 * The card renders immediately as "running" — the mux delivers this frame the
 * moment the host admits the command, which is the phone's in-stream feedback
 * while a long command like `/compact` works. A `command/done` that already
 * folded (out-of-order replay) is never rolled back to running.
 */
function applyCommandRun(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const commandId = pickString(data['commandId']) ?? syntheticId('command', event.seq)
  const existing = state.byId.get(commandId)
  if (existing !== undefined && existing.kind === 'command' && existing.commandPhase !== 'running') return
  const name = pickString(data['name']) ?? ''
  const args = pickString(data['args']) ?? ''
  const message: RenderMessage = {
    id: commandId,
    kind: 'command',
    text: '',
    commandLine: args === '' ? `/${name}` : `/${name} ${args}`,
    commandPhase: 'running',
    seq: event.seq,
    time: event.time,
  }
  if (existing !== undefined) replaceMessage(state, existing, message)
  else {
    state.messages.push(message)
    state.byId.set(message.id, message)
  }
}

/**
 * Settle the command card from `command/done` (data = `{ commandId, kind,
 * text? }`). A missing run (windowed history started between the pair, or a
 * cross-window replay) still renders the settled card; its line is unknown,
 * so only the result text shows.
 */
function applyCommandDone(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const commandId = pickString(data['commandId']) ?? syntheticId('command', event.seq)
  const phase = pickString(data['kind']) === 'error' ? 'error' : 'success'
  const resultText = pickString(data['text']) ?? ''
  const existing = state.byId.get(commandId)
  const line = existing !== undefined && existing.kind === 'command' ? existing.commandLine : undefined
  const text = resultText !== ''
    ? resultText
    : line !== undefined ? `${line} · 已执行` : '命令已执行'
  const message: RenderMessage = {
    id: commandId,
    kind: 'command',
    text,
    ...(line !== undefined ? { commandLine: line } : {}),
    commandPhase: phase,
    seq: event.seq,
    time: event.time,
  }
  if (existing !== undefined) replaceMessage(state, existing, message)
  else {
    state.messages.push(message)
    state.byId.set(message.id, message)
  }
}

/**
 * Record a turn's start time. `turn/start` renders nothing on its own, but the
 * turn tail needs the anchor to report how long the turn took.
 */
function applyTurnStart(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const turn = pickNumber(data['turn'])
  if (turn !== undefined) state.openTurn = turn
  // 新一轮从第一步重新数：不清会让新轮里缺 step 的分片沿用上一轮的步号。
  state.openStep = undefined
  if (turn !== undefined) state.turnStarts.set(turn, event.time)
  // 真的 turn/start 到了：外部种进来的"当前轮起点"就该退场，别留给下一轮。
  state.openTurnStart = undefined
}

/**
 * 窗口里最新的 assistant 轮号（收工定格判「这是不是当前那一轮」用）。
 */
function newestAssistantTurn(state: FoldState): number | undefined {
  let newest: number | undefined
  for (const message of state.messages) {
    if (message.kind !== 'assistant') continue
    const turn = state.messageTurn.get(message.id) ?? message.turn
    if (turn !== undefined && (newest === undefined || turn > newest)) newest = turn
  }
  return newest
}

/**
 * 一轮里最早的可信起点——`turn/start` 不在折叠状态里时的锚点兜底。
 *
 * turn/end 只带轮号，时长必须靠锚点算；而一个跑了十几分钟的回合，它的
 * turn/start 与窗口切口之间隔着几百条事件，翻页补读也够不着。这时退回"这一轮
 * 手头最早的证据"：行自己带的 turnStartAt（服务端折叠时盖上去的），或者最早
 * 那一行的时间。前者是真正的起点，后者比真正的起点晚几秒（生成第一步的耗时）
 * ——但永远有值，于是"完全没有用时"变成"略短一点的用时"。
 */
function earliestTurnTime(state: FoldState, turn: number): number | undefined {
  let earliest: number | undefined
  for (const message of state.messages) {
    if (message.kind !== 'assistant') continue
    if (state.messageTurn.get(message.id) !== turn) continue
    for (const candidate of [message.turnStartAt, message.time]) {
      if (typeof candidate !== 'number' || !Number.isFinite(candidate)) continue
      if (earliest === undefined || candidate < earliest) earliest = candidate
    }
  }
  return earliest
}

/**
 * Fold `deliverables/presented` (data = `{ turn, callId, files }`): the files a
 * `present` call declared this turn. Entries are validated like the desktop's
 * `isPresentedFile` (a non-empty path is mandatory) and deduped by path, so a
 * replayed window cannot double a card.
 */
function applyPresented(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const turn = pickNumber(data['turn'])
  const files = data['files']
  if (turn === undefined || !Array.isArray(files)) return
  const existing = state.presented.get(turn) ?? []
  const seen = new Set(existing.map(file => file.path))
  const next = [...existing]
  for (const entry of files) {
    if (!isRecord(entry)) continue
    const path = pickString(entry['path'])
    if (path === undefined || seen.has(path)) continue
    const description = pickString(entry['description'])
    seen.add(path)
    next.push(description === undefined ? { path } : { path, description })
  }
  if (next.length !== existing.length) state.presented.set(turn, next)
}

/** Workspace paths this turn's tool views mutated, in first-seen order. */
function producedFilesOf(messages: readonly RenderMessage[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const message of messages) {
    for (const tool of message.tools ?? []) {
      for (const path of producedPathsOf(tool)) {
        if (seen.has(path)) continue
        seen.add(path)
        out.push(path)
      }
    }
  }
  return out
}

/**
 * Tool names whose arguments name the file they change.
 *
 *  The diff view is the *live* half of a turn's output list: the mux presenters
 *  attach `view.diffs` to a tool event as it streams, and a page folded from
 *  history only carries it when that deployment's presenter happened to be
 *  registered for that call. The arguments are the durable half — they sit in
 *  the log, so any page folded from the log has them. Reading them is what
 *  keeps the turn-tail card alive across a reload.
 */
const MUTATING_TOOL_NAMES = new Set([
  'write', 'write_file', 'edit', 'edit_file', 'multiedit', 'multi_edit',
  'notebook_edit', 'apply_patch', 'create_file', 'str_replace_editor',
])

/** Argument keys that name the target file of a write-ish tool call. */
const ARG_PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'target_file', 'abs_path'] as const

/** Parse a tool call's raw arguments into an object, when they are one. */
function parseArguments(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Files a tool RESULT's meta records as changed.
 *
 * `edit` results carry `{ path, diffs: [{ path, oldText, newText }] }`; a plain
 * write carries `{ path }`. Everything else (`read` carries `{ path }` too, a
 * shell call carries only `{ cwd }`) must not count as a produced file, so the
 * tool name guards the bare-path case.
 * @param toolName - the call's tool name.
 * @param meta - the `tool/result` event's meta object.
 * @returns changed file paths, deduped.
 */
function metaPathsOf(toolName: string, meta: Record<string, unknown>): string[] {
  const out: string[] = []
  const diffs = meta['diffs']
  if (Array.isArray(diffs)) {
    for (const raw of diffs) {
      if (!isRecord(raw)) continue
      const path = pickString(raw['path'])
      if (path !== undefined && path !== '') out.push(path)
    }
  }
  if (out.length === 0 && MUTATING_TOOL_NAMES.has(toolName.toLowerCase())) {
    const path = pickString(meta['path'])
    if (path !== undefined && path !== '') out.push(path)
  }
  return [...new Set(out)]
}

/**
 * Files one tool call reports mutating: its diff view first (that is what the
 * desktop renders), then the result meta (survives stripped arguments), then
 * the call's own arguments.
 */
function producedPathsOf(tool: ToolCallInfo): string[] {
  const fromView: string[] = []
  for (const diff of tool.view?.diffs ?? []) {
    if (looksLikePath(diff.path)) fromView.push(diff.path)
  }
  if (fromView.length > 0) return fromView
  const fromMeta = (tool.metaPaths ?? []).filter(path => looksLikePath(path))
  if (fromMeta.length > 0) return fromMeta
  if (!MUTATING_TOOL_NAMES.has(tool.name.toLowerCase())) return []
  const args = parseArguments(tool.arguments)
  if (args === undefined) return []
  const out: string[] = []
  for (const key of ARG_PATH_KEYS) {
    const path = pickString(args[key])
    if (path !== undefined && path !== '' && looksLikePath(path)) out.push(path)
  }
  return out
}

/**
 * 看起来像"文件路径"吗？
 *
 * 真机证据（2026-10-31，turn=114）：某个写类工具的路径参数解析出裸词 `memory`，
 * 于是"本轮产出"卡片上多出一条 `·memory` —— 用户看到的是一个本不存在的文件。
 * 交付物必须是路径：带分隔符，或者带扩展名。裸词一律不算。
 */
function looksLikePath(path: string): boolean {
  if (path.includes('/') || path.includes('\\')) return true
  return /\.[A-Za-z0-9]{1,8}$/.test(path)
}

/** Files a `present` call declared, recovered from its arguments. */
function presentedFromArguments(tool: ToolCallInfo): TurnDeliverable[] {
  if (tool.name.toLowerCase() !== 'present') return []
  const args = parseArguments(tool.arguments)
  const files = args?.['files']
  if (!Array.isArray(files)) return []
  const out: TurnDeliverable[] = []
  for (const entry of files) {
    if (!isRecord(entry)) continue
    const path = pickString(entry['path'])
    if (path === undefined || path === '') continue
    const description = pickString(entry['description'])
    out.push(description === undefined ? { path } : { path, description })
  }
  return out
}

/** Row id of a turn's report row (stable, so a replayed window replaces it). */
function turnTailId(turn: number | undefined): string {
  return `turn-tail:${turn === undefined ? 'last' : turn}`
}

/** True for the turn-tail report row (never an assistant step row). */
function isTurnTailRow(message: RenderMessage): boolean {
  return message.id.startsWith('turn-tail:')
}

/** True when a report row actually lists something (an empty one renders as nothing). */
function reportsAnything(message: RenderMessage | undefined): boolean {
  if (message === undefined) return false
  return (message.deliverables?.length ?? 0) + (message.produced?.length ?? 0) > 0
}

/**
 * The turns the list shows that have finished — every turn whose card is already
 * decided (a running turn has no card yet, by design).
 *
 * 卡片的来源是日志里那一轮的 `tool/result` meta，不是页。页给的行可能被投影剥掉
 * 参数、被窗口截掉一轮早先的调用，据此推"产出了什么"一会儿对一会儿错；这个函数
 * 只回答"列表里有哪些回合已经收工"，由调用方去日志里把它们挨个折一遍。
 * @param rows - folded rows shown on screen.
 * @returns finished turn numbers, oldest first.
 */
export function completedTurns(rows: readonly RenderMessage[]): number[] {
  const out = new Set<number>()
  for (const row of rows) {
    if (row.turn === undefined || isTurnTailRow(row)) continue
    if ((row.tools ?? []).some(tool => tool.state === 'running')) continue
    out.add(row.turn)
  }
  return [...out].sort((left, right) => left - right)
}

/**
 * True when this page holds a completed turn that handed files back but no
 * report row for it — i.e. the card is missing although something was made.
 *
 * The page alone cannot tell whether such a turn exists: the tool names survive
 * every projection, the arguments and diff views need not. So this is the
 * condition under which the surface reads the events themselves instead of
 * guessing, and `mergeTurnReports` folds that answer back in.
 * @param rows - folded page rows.
 * @returns whether the page is missing at least one expected report row.
 */
export function expectsTurnReport(rows: readonly RenderMessage[]): boolean {
  return missingTurnReports(rows).length > 0
}

/**
 * The turns whose card the page cannot produce: a completed turn with rows yet
 * no report row carrying content.
 *
 * 判据不能挂在工具名上：窗口只留最近的几步时，一轮里早先的 `edit`/`write` 会被
 * 截掉，页里只剩 `pwsh` —— 真机就是这么"卡片彻底不见了"，而日志里那一轮明明改了
 * 文件（`tool/result` 的 meta 里有 diffs）。所以只要这一轮没卡就问一次日志，日志
 * 折出来没有产出才是真的没有。
 * @param rows - folded page rows.
 * @returns the turn numbers still missing a report, oldest first.
 */
export function missingTurnReports(rows: readonly RenderMessage[], openTurn?: number): number[] {
  const reported = new Set<number>()
  const hasRows = new Set<number>()
  for (const row of rows) {
    if (row.turn === undefined) continue
    if (isTurnTailRow(row)) {
      if (reportsAnything(row)) reported.add(row.turn)
      continue
    }
    // 跑着的行不算"已完成"：那一轮结束前本来就不该有卡。
    if ((row.tools ?? []).some(tool => tool.state === 'running')) continue
    // 纯聊天回合（一个工具都没调）不可能产出文件，不必为它读日志。
    if ((row.tools ?? []).length === 0) continue
    hasRows.add(row.turn)
  }
  // 正在跑的那一轮不算「缺卡」：它本来就不该有卡；回读日志只会把还没结束的回合
  // 当成已完成（真机：这一轮还在跑，卡片却已是 ✅完成）。
  return [...hasRows]
    .filter(turn => !reported.has(turn))
    .filter(turn => turn !== openTurn)
    .sort((left, right) => left - right)
}

/**
 * Merge one authoritative report row over a page-guessed one.
 *
 * 页里那张是猜的（窗口截断会让它少列文件），日志折出来的才是这一轮真正交回的
 * 东西。所以以日志那张为准（时间、序号、清单都取它），但文件清单取并集 —— 万一
 * 日志翻页没翻到整轮，也不至于把页里已经显示的文件抹掉。
 * @param guessed - the row already on screen.
 * @param recovered - the row folded from the event log.
 * @returns the row to display.
 */
function preferRecoveredReport(guessed: RenderMessage, recovered: RenderMessage): RenderMessage {
  // 顺序：**屏幕上已显示的那些先保留原顺序**，真卡多出来的追加在后面。
  //
  // 以前是"真卡在前 + 猜卡补漏"，于是同一个 1 文件的卡会从 `·memory` 变成
  // `PS1restart-dsh` —— 用户看到"卡片内容被改写了"（2026-10-31 long-session 场景复现）。
  // 内容取并集是对的，但**顺序必须稳定**：只追加、不重排。
  const deliverables = [...(guessed.deliverables ?? [])]
  const seenDeliverable = new Set(deliverables.map(file => file.path))
  for (const file of recovered.deliverables ?? []) {
    if (seenDeliverable.has(file.path)) continue
    seenDeliverable.add(file.path)
    deliverables.push(file)
  }
  const produced = [...(guessed.produced ?? [])]
  const seenProduced = new Set(produced)
  for (const path of recovered.produced ?? []) {
    if (seenProduced.has(path)) continue
    seenProduced.add(path)
    produced.push(path)
  }
  return {
    ...recovered,
    ...(deliverables.length > 0 ? { deliverables } : {}),
    ...(produced.length > 0 ? { produced } : {}),
  }
}

/**
 * Fold report rows recovered from raw events into a page that lacked them.
 *
 * The recovered rows are authoritative: they come from the turn's own events,
 * while a page-supplied row is only what that projection happened to keep. A
 * page row for the same turn is therefore replaced (its files are unioned in,
 * never dropped). A recovered row lands right after that turn's last row, or at
 * the end when the page never saw the turn.
 * @param rows - current folded rows.
 * @param tails - report rows folded from the event log.
 * @returns the merged row list.
 */
export function mergeTurnReports(
  rows: readonly RenderMessage[],
  tails: readonly RenderMessage[],
): RenderMessage[] {
  let out = [...rows]
  for (const tail of tails) {
    if (!isTurnTailRow(tail) || !reportsAnything(tail)) continue
    const existing = out.find(row => row.id === tail.id)
    if (existing !== undefined) {
      out = out.map(row => (row.id === tail.id
        ? (reportsAnything(existing) ? preferRecoveredReport(existing, tail) : tail)
        : row))
      continue
    }
    const sameTurn = out.filter(row => row.turn === tail.turn && !isTurnTailRow(row))
    const anchor = sameTurn[sameTurn.length - 1]
    if (anchor === undefined) {
      out.push(tail)
      continue
    }
    out.splice(out.indexOf(anchor) + 1, 0, tail)
  }
  return out
}

﻿/**
 * 把已显示的过程条 / 交付卡带进新加载的行列表。
 *
 * 换列表时卡片整片消失会闪（"点进会话，卡片突然又消失了"），所以要带过来。
 *
 * 2026-11-16 修：卡必须和它的正文行成对保留。之前只管卡 —— carried 只要页里还有该轮
 * 的任意非尾卡行就留卡，可入口页只给十几个事件，该轮的正文常常不在窗口里，留下的那条
 * 只是 text 为空的过程行；orphaned 更直接：页里完全没有该轮时也留最近 2 张卡。真机实测
 * （冷启动 832ms）：一屏 6 张卡，其中 4 张所属行的完整文本只有「成了 7分57秒 51 次工具
 * 调用 改 10 个文件 · 运行命令 …」，没有任何正文 —— 屏幕上就是一摞孤零零的过程条。
 *
 * 现在的口径：
 * - 页里该轮有正文（非尾卡行且 text 非空）→ 卡跟着留下，并进那一行；
 * - 页里该轮没有正文、但上一帧有 → 卡连同那条正文行一起带回来（正文行插在列表最前，
 *   它比窗口内的轮都早）；
 * - 上一帧也只有卡（正文早就不在任何一帧里）→ 卡不留。留一张永远长不出正文的卡，
 *   就是用户看到的"多条过程条"。
 *
 * @param previous - 屏幕上已有的行。
 * @param next - 替换它们的行。
 * @returns 新行，其中仍相关的过程条 / 交付卡已被保留。
 */
export function keepTurnReports(
  previous: readonly RenderMessage[],
  next: readonly RenderMessage[],
): RenderMessage[] {
  const bodyTextOf = (row: RenderMessage): string => (row.text ?? '').trim()
  const bodyRowOf = (rows: readonly RenderMessage[], turn: number): RenderMessage | undefined =>
    rows.find(row => row.turn === turn && !isTurnTailRow(row) && bodyTextOf(row) !== '')
  const reportRows = previous.filter(row => isTurnTailRow(row) && reportsAnything(row) && row.turn !== undefined)
  // 页里还有这一轮正文的：卡留在原处（并进那一行）。
  const carried = reportRows.filter(row => bodyRowOf(next, row.turn!) !== undefined)
  // 页里完全看不到这一轮：卡要和上一帧里它的正文行一起回来，否则就是孤卡。
  const newestInPage = next.reduce((max, row) => Math.max(max, row.turn ?? 0), 0)
  const carriedTurns = new Set(carried.map(row => row.turn!))
  const pairs: { card: RenderMessage; body: RenderMessage }[] = []
  for (const card of reportRows) {
    const turn = card.turn!
    if (carriedTurns.has(turn)) continue
    if (newestInPage === 0) break
    if (next.some(row => row.turn === turn)) continue
    if (turn > newestInPage || newestInPage - turn > KEEP_ORPHAN_REPORT_TURNS) continue
    const body = bodyRowOf(previous, turn)
    if (body === undefined) continue
    if (!pairs.some(pair => pair.card.turn === turn)) pairs.push({ card, body })
    if (pairs.length >= KEEP_ORPHAN_REPORT_TURNS) break
  }
  if (carried.length === 0 && pairs.length === 0) return [...next]
  // 成对带回来的正文行比页里所有轮都早：按轮次升序放在列表最前。
  const olderBodies = pairs
    .map(pair => pair.body)
    .sort((left, right) => (left.turn ?? 0) - (right.turn ?? 0))
  const withBodies = [...olderBodies, ...next]
  const kept = [...carried, ...pairs.map(pair => pair.card)]
  return mergeTurnReports(withBodies, kept)
}

/**
 * 一行的身份：跟 surface 的 React key 同源（(turn, step) 优先，否则 id）。
 * 只有同身份的两行才谈得上"谁更全"。
 */
/** 换列表时最多替屏幕上保留多少「页窗口之外的更早行」。 */
const MAX_KEPT_OLDER_ROWS = 200
/** 换列表时，页里已经没有那一轮的行，仍替屏幕上保留几张最近的交付卡。 */
export const KEEP_ORPHAN_REPORT_TURNS = 2

/**
 * 给缺轮号的助手行补上轮号（**合并之前**跑，全客户端只此一份实现）。
 *
 * 为什么必须有：行的身份是 `(turn, step)`，而实时折出来的行早期没有 turn。
 * 之前身份会退化到 `row.id`，而缓存快照 / 尾页 / 实时帧三个生产者给的 id 各不相同
 * —— 同一行于是被存成两条，屏幕上就是同一轮两张过程卡（进会话那一刻最容易撞上）。
 *
 * 规则保守：中间没有用户行插进来，就沿用上一条助手行的轮号；遇到用户行即清空。
 * 没有需要补的行时返回**原数组**（保持引用，避免多余重渲染）。
 */
/**
 * 用**与轮号无关的强证据**收敛重复行：同一批工具调用被画了两遍，或两行的 seq 区间重叠。
 *
 * 为什么需要这一层（2026-11-12 用户在真机上又看到「同一轮的过程条出现两三次」）：
 *
 * `dedupeSameStep` 的身份键是 `t{turn}s{step}` / `t{turn}c{callIds}` —— **只要有一边
 * 缺 `turn`（或两边 step 不同、callId 集合不同），它就直接放弃**，两行原样留下。
 * 真机上「页面快照行」和「实时流行」恰恰是这种形态：一边带轮号、一边没有；
 * 两份快照的工具计数也不完全一样（119 次 vs 110 次），callId 集合只是包含关系，
 * 拼出来的键不相等。
 *
 * `session/duplicate-report.ts` 的 `findDuplicateCards` 早就会用强证据认出这种重复
 * （共享 callId / seq 区间重叠），但它只负责**上报**，没有参与去重 ——
 * 检测器认得出、去重器认不出，重复卡片就一直在真机上冒。
 *
 * 这一层把同一套证据接到去重上：证据成立就留下「信息更全」的那份。
 * 一次工具调用只有一个 `callId`，一条消息只有一个 seq 区间，同一批数据的两份快照
 * 必然共享其中之一；而同一轮的相邻两步 seq 不重叠，不会被误伤。
 *
 * @param rows - 渲染行
 * @returns 收敛后的行（顺序保持）
 */
export function collapseDuplicateRows(rows: readonly RenderMessage[]): RenderMessage[] {
  if (rows.length < 2) return [...rows]
  const scoreOf = (item: RenderMessage): number =>
    (item.tools?.length ?? 0) * 1000
    + (item.text?.length ?? 0)
    + (item.deliverables?.length ?? 0) * 500
    + (item.flow?.length ?? 0) * 100
  const drop = new Set<number>()
  const assistants: number[] = []
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]?.kind === 'assistant') assistants.push(index)
  }
  for (let a = 0; a < assistants.length; a += 1) {
    for (let b = a + 1; b < assistants.length; b += 1) {
      const leftIndex = assistants[a]!
      const rightIndex = assistants[b]!
      if (drop.has(leftIndex) || drop.has(rightIndex)) continue
      const left = rows[leftIndex]!
      const right = rows[rightIndex]!
      const callIds = new Set((left.tools ?? []).map(tool => tool.callId))
      const sharedTool = (right.tools ?? []).some(tool => callIds.has(tool.callId))
      const leftMin = left.startSeq ?? left.seq
      const rightMin = right.startSeq ?? right.seq
      const overlapSeq = left.seq >= rightMin && right.seq >= leftMin && left.id !== right.id
      if (!sharedTool && !overlapSeq) continue
      drop.add(scoreOf(left) >= scoreOf(right) ? rightIndex : leftIndex)
    }
  }
  if (drop.size === 0) return [...rows]
  return rows.filter((_, index) => !drop.has(index))
}

/**
 * 合并"同一回合的同一个步骤"被两份页各画了一次的行。
 *
 * 为什么需要（2026-11-01 压测实测 `turn112x2`）：进会话时先画缓存页、再换网络页，
 * 同一步骤在两份页里的 `seq` 可能不同，于是 `sameRenderedRow` 认不出它们是同一行，
 * 屏幕上就短暂出现**同一轮两张过程卡**。判据用"轮次 + 步骤"（`turn` + `step`），
 * 二者都明确相等时才合并，保留信息更全的那份（工具更多 / 正文更长）。
 */
export function dedupeSameStep(rows: readonly RenderMessage[]): readonly RenderMessage[] {
  const scoreOf = (item: RenderMessage): number =>
    (item.tools?.length ?? 0) * 100 + (item.text?.length ?? 0) + (item.deliverables?.length ?? 0) * 50
  /** 这一行"画出来会不会有过程卡"。 */
  const hasProcess = (item: RenderMessage): boolean =>
    item.kind === 'assistant'
    && (item.tools !== undefined || item.flow !== undefined || item.reasoning !== undefined)
  /** 一轮一步的稳定身份：同一批工具调用就是同一步（缓存页/网络页会给不同 id 和 seq）。 */
  const stepKeyOf = (item: RenderMessage): string | undefined => {
    if (item.kind !== 'assistant' || item.turn === undefined) return undefined
    if (item.step !== undefined) return `t${item.turn}s${item.step}`
    const callIds = (item.tools ?? []).map(tool => tool.callId).filter(id => typeof id === 'string')
    if (callIds.length > 0) return `t${item.turn}c${[...callIds].sort().join(',')}`
    return undefined
  }

  const best = new Map<string, number>()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row === undefined) continue
    const key = stepKeyOf(row)
    if (key === undefined) continue
    const previous = best.get(key)
    if (previous === undefined) { best.set(key, i); continue }
    if (scoreOf(row) >= scoreOf(rows[previous] as RenderMessage)) best.set(key, i)
  }

  // 合成补位行（`live-proc:`）：同一轮已经有**真实行**带过程信息时，它必须让位。
  let drop: Set<number> | undefined
  const syntheticTurns = new Set<number>()
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row === undefined) continue
    if (typeof row.id === 'string' && row.id.startsWith('live-proc:')) continue
    if (row.turn !== undefined && hasProcess(row)) syntheticTurns.add(row.turn)
  }

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row === undefined) continue
    const key = stepKeyOf(row)
    if (key !== undefined && best.get(key) !== i) {
      if (drop === undefined) drop = new Set()
      drop.add(i)
      continue
    }
    if (typeof row.id === 'string' && row.id.startsWith('live-proc:')
      && row.turn !== undefined && syntheticTurns.has(row.turn)) {
      if (drop === undefined) drop = new Set()
      drop.add(i)
    }
  }
  if (drop === undefined) return rows
  return rows.filter((_, index) => drop?.has(index) !== true)
}

/**
 * 两行"画出来会一模一样"吗（用来复用旧对象，避免无意义重渲染）。
 *
 * 为什么需要：进会话时网络页会给出同一行的一份新对象（内容相同），React 收到新对象
 * 就重渲染 —— 交付卡、工具卡都会"重新画一遍"，用户看到的就是"卡片重新渲染显示"。
 * 内容等价时**返回旧对象**，React 就跳过这次渲染。
 *
 * 只比较影响渲染的字段，不比对象引用，也不做深比较（开销可控）。
 */
function sameRenderedRow(left: RenderMessage, right: RenderMessage): boolean {
  if (left === right) return true
  if (left.kind !== right.kind) return false
  if (left.turn !== right.turn || left.step !== right.step) return false
  if (left.seq !== right.seq) return false
  if (left.pending !== right.pending) return false
  if ((left.text ?? '') !== (right.text ?? '')) return false
  if ((left.reasoning ?? '') !== (right.reasoning ?? '')) return false
  if ((left.toolSummary ?? '') !== (right.toolSummary ?? '')) return false
  const leftTools = left.tools ?? []
  const rightTools = right.tools ?? []
  if (leftTools.length !== rightTools.length) return false
  for (let index = 0; index < leftTools.length; index += 1) {
    const a = leftTools[index]
    const b = rightTools[index]
    if (a === undefined || b === undefined) return false
    if (a.callId !== b.callId || a.state !== b.state || a.name !== b.name) return false
  }
  const leftFiles = left.deliverables ?? []
  const rightFiles = right.deliverables ?? []
  if (leftFiles.length !== rightFiles.length) return false
  for (let index = 0; index < leftFiles.length; index += 1) {
    if (leftFiles[index]?.path !== rightFiles[index]?.path) return false
  }
  if ((left.flow?.length ?? 0) !== (right.flow?.length ?? 0)) return false
  return true
}



/**
 * 同一次工具调用的两个版本，合并成"状态取新的、内容取全的"。
 *
 * 页（宿主折叠窗口）会把参数剥掉、把早先的调用截掉；屏幕上那份是当时逐个事件折出来
 * 的，参数和 diff 视图都还在。换列表时不能因为页更"新"就把这些丢掉 —— 丢了就是真机
 * 那句"拉历史的那一下屏幕闪一下"：卡片、diff、命令参数集体消失，再异步补回来。
 */
function richerTool(next: ToolCallInfo, previous: ToolCallInfo | undefined): ToolCallInfo {
  if (previous === undefined) return next
  return {
    ...previous,
    ...next,
    // 参数/视图页那边常常是空的：空就留屏幕上那份（状态仍用页的，它更新）。
    ...(next.arguments === undefined || next.arguments === '' ? { arguments: previous.arguments } : {}),
    ...(next.view === undefined ? { view: previous.view } : {}),
  }
}

/**
 * 把新列表里"比屏幕上更残缺"的行，换成屏幕上那份更全的版本。
 *
 * 进会话的顺序是：内存快照（当时逐事件折出来的完整版）→ 网络尾页（宿主投影，参数被
 * 剥掉、不带报告行）→ 铺开的更早几页。页更"权威"，但更**穷**：直接整份替换，屏幕上
 * 就会看到卡片消失、diff 收起、工具行参数清空，然后卡片补读再异步挂回来 —— 用户看到
 * 的就是"拉历史的时候闪一下"。
 *
 * 所以换列表时逐行比较：同身份的两行合并（状态/时间用新的，参数/视图/报告用全的），
 * 只有真正变了才产生新行；一行都没变时**原样返回上一个数组**，React 不重绘。
 *
 * @param previous - 屏幕上那份（可能更全）。
 * @param next - 新折出来的那份（更新，但可能更穷）。
 * @returns the rows to render; `previous` itself when nothing changed.
 */
/**
 * 最后一道保险：**同一个 message id 只许出现一次**。
 *
 * 2026-11-01 真机：重新进入一条**正在跑**的会话时，屏幕上每一行都出现了两遍
 * （实测 16 个 id 各 2 份 / 32 行）。根因是同一轮的行从两个来源进来时"身份"算得不一样
 * （一个带轮号一个不带），preferRicherRows 按身份去重就漏了它们。
 *
 * 这里按**渲染键**（DOM 上那个 id）再兜一次：保留信息更全的那一条，位置用第一次出现的。
 */
export function dedupeById(rows: readonly RenderMessage[]): RenderMessage[] {
  const seen = new Map<string, number>()
  const out: RenderMessage[] = []
  for (const row of rows) {
    const index = seen.get(row.id)
    if (index === undefined) {
      seen.set(row.id, out.length)
      out.push(row)
      continue
    }
    const kept = out[index]!
    // 保留"更全"的那份：正文更长 / 带交付物 / 带计划 的胜出
    const score = (candidate: RenderMessage): number =>
      (candidate.text?.length ?? 0)
      + (candidate.deliverables?.length ?? 0) * 1000
      + (candidate.produced?.length ?? 0) * 500
      + (candidate.plan === undefined ? 0 : 300)
    if (score(row) > score(kept)) out[index] = row
  }
  return out
}

export function preferRicherRows(
  previousInput: readonly RenderMessage[],
  nextInput: readonly RenderMessage[],
): RenderMessage[] {
  // 三个生产者（缓存快照 / 尾页 / 实时帧）的行都从这里进，先统一补轮号再谈身份 ——
  // 身份一旦只认位置，同一行就不可能出现两份。
  const previous = normalizeTranscriptRows(previousInput)
  const next = normalizeTranscriptRows(nextInput)
  if (previous.length === 0 || next.length === 0) return [...next]
  const previousById = new Map<string, RenderMessage>()
  /** step → 屏幕上的那一行：只在**来行缺轮号**时兜底用。 */
  const previousByStep = new Map<number, RenderMessage>()
  for (const row of previous) {
    previousById.set(rowIdentity(row), row)
    if (row.turn !== undefined && row.step !== undefined) previousByStep.set(row.step, row)
  }
  // 页是一段窗口：它比屏幕上那份**短**是常态（尾页 25 行 vs 屏幕上 120 行）。窗口
  // 覆盖不到的、更早的那些行不能跟着被丢掉 —— 丢了就是"拉历史那一下列表塌一半再长
  // 回来"，正是真机看到的那一闪。保留比页首更早的那一段（上限防止无限增长）。
  const firstNextSeq = next[0]!.startSeq ?? next[0]!.seq
  const keptOlder = previous
    .filter(row => (row.startSeq ?? row.seq) < firstNextSeq)
    .slice(-MAX_KEPT_OLDER_ROWS)
  /*
   * **页是"这一轮的部分视图"还是"整轮替换"**（2026-12-04 根治）。
   *
   * 旧判据只看位置：比页首更早的行保留，**页覆盖范围内**、页里却没有的行一律丢掉。
   * 于是页只要比屏幕略旧（宿主窗口缓存没被 push 最后一帧刷新、或窗口在轮边界截断），
   * 屏幕上那一轮的最后一段正文就被静默抹掉 —— 真机表现是"过程卡还在，正文没了"，
   * 而所有折叠/去重都正常（回放实测：单帧折叠链路一路留着它）。
   *
   * 判据换成覆盖关系：页里没有任何一行**覆盖**它的 seq（行的 `startSeq..seq` 就是它
   * 覆盖的事件区间），说明这一段事件页根本没表达出来 → 它是漏帧，保留；反过来，页里有
   * 一行覆盖它（同一轮已被并成一行，或同一行换了个身份），页已经表达过 → 不重复保留。
   */
  const pageTailSeq = next[next.length - 1]!.seq
  const covered = (seq: number): boolean => next.some((row) => {
    const start = row.startSeq ?? row.seq
    return start <= seq && row.seq >= seq
  })
  const carried = previous.filter((row) => {
    if (next.some(other => rowIdentity(other) === rowIdentity(row))) return false
    // 页比屏幕还旧（尾页没吃到最后一帧）：屏上这几行是更新的真相，不能因为页里没有就丢。
    if (row.seq > pageTailSeq) return true
    if (row.seq < firstNextSeq) return false
    // 在页覆盖范围内、页里却没有任何一行覆盖它 → 页把这段事件漏了（不是"替换"）。
    return !covered(row.seq)
  })
  /** 按 seq 归位：补回来的行夹在页的行中间，不能整段塞到最前。 */
  const seeded = carried.length === 0
    ? keptOlder
    : [...keptOlder, ...carried].sort((left, right) => (left.startSeq ?? left.seq) - (right.startSeq ?? right.seq))
  const merged: RenderMessage[] = []
  /** 身份 → 它在 merged 里的下标。同身份的行只出现一次，后来者就地合并。 */
  const slots = new Map<string, number>()
  const pushOrMerge = (row: RenderMessage): void => {
    const identity = rowIdentity(row)
    const at = slots.get(identity)
    if (at === undefined) {
      slots.set(identity, merged.length)
      merged.push(row)
      return
    }
    // 已经在数组里（来自 keptOlder 的更早那份，或者页里先到的同一行）：就地合并，
    // 而不是丢掉或再推一份。以前 turn 行（交付卡）走「页说啥就是啥」的快捷路径：
    // ①页里没有这张卡、它又被 keptOlder 留着时，页再推一遍 → 同一行两份，屏幕上就是
    // 多条过程条 + 闪一下；②页那份是「瘦版」（没有 plan / 交付物 / 用时），直接把更全的
    // 那份顶掉 → 计划和交付卡消失。现在所有行走同一条合并路径。
    // 内容等价时**复用旧对象**：React 拿到同一个引用就跳过这次渲染，
    // 交付卡/工具卡不会在"网络页到达"那一拍被重画一遍（真机："卡片重新渲染显示"）。
    const mergedRow = mergeRows(merged[at]!, row)
    merged[at] = sameRenderedRow(merged[at]!, mergedRow) ? merged[at]! : mergedRow
  }
  for (const older of seeded) pushOrMerge(older)
  for (const row of next) {
    // 真机（2026-10-29）：尾页每步一行（turn 98 step 3），实时流折出来的那段还没经历
    // `turn/start`、轮号是 undefined，id 又是另一套 —— 只按 id 找不到同一行，于是两行
    // 都留着，同一轮被画成两张过程卡（时间还对得上，最容易误认为「跑了两遍」）。
    // 来行缺轮号但带着 step 时，用 step 找回屏幕上那一行就地合并。
    const byId = previousById.get(rowIdentity(row))
    const byStep = byId === undefined && row.turn === undefined && row.step !== undefined
      ? previousByStep.get(row.step)
      : undefined
    const before = byId ?? byStep
    pushOrMerge(before === undefined ? row : mergeRows(before, row))
  }
  // 同一个 message id 只能留一份：页切会把一个回合切成「半截行」（只有第一步）和
  // 「整回合行」（startSeq..最后一步）两个版本，两版都进列表就是两张同 id 的卡；而
  // 半截行一旦胜出，这一回合后面几步的正文就再也渲染不出来 —— 索引收过那些正文，
  // 搜索于是指到一段屏幕上不存在的文字（真机：命中 seq=1165 落在一张只画到 1136
  // 的卡上，一个高亮都没有）。这里按「跨度大、正文全」的那份收敛。
  const deduped: RenderMessage[] = []
  const seenAt = new Map<string, number>()
  for (const row of merged) {
    const at = seenAt.get(row.id)
    if (at === undefined) {
      seenAt.set(row.id, deduped.length)
      deduped.push(row)
      continue
    }
    deduped[at] = heavierRow(deduped[at]!, row)
  }
  return deduped
}

/**
 * 同一身份的两行合并：状态/时间用新的（页更权威），内容用全的（屏幕上那份是逐事件
 * 折出来的，参数、diff、交付物、计划都还在）。
 */
function mergeRows(before: RenderMessage, row: RenderMessage): RenderMessage {
  const tools = row.tools === undefined
    ? before.tools
    : row.tools.map(tool => richerTool(tool, before.tools?.find(other => other.callId === tool.callId)))
  const unionTools = tools === undefined
    ? undefined
    : [
      ...tools,
      ...(before.tools ?? []).filter(old => !tools.some(tool => tool.callId === old.callId)),
    ]
  /*
   * 正文、stepTexts、stepSeqs、flow 是**同一份内容的四个视图**，必须来自同一侧。
   *
   * 2026-12-16 真机：截图里多条用户气泡挤在一起，助手行不见了。日志里正文都在；
   * 原因是 mergeRows 以前只护住「更长的 text」，却让 `...row` 把另一侧的
   * stepTexts/stepSeqs 盖过来 → text 完整、stepTexts 末项是空串 →
   * processModel 判 answer=undefined；旧轮的过程卡又被 hideHistoricalProcessCards
   * 隐藏 → 整条助手行渲染成空，只剩用户气泡。
   *
   * 步骤数组更多的那一侧是更完整的内容；两份步数相同（或都没有步骤数组）时，
   * 才沿用“页说新内容用页、截断前缀留旧正文”的旧规则。选好一侧后四个字段
   * 一起取/一起不要，跨侧拼接会再造出“text 与 stepTexts 对不上”的坏行。
   */
  const beforeSteps = before.stepSeqs?.length ?? 0
  const rowSteps = row.stepSeqs?.length ?? 0
  const keepBeforeText = row.text === ''
    || (before.text !== '' && row.text !== '' && row.text.length < before.text.length
      && before.text.startsWith(row.text))
  const contentSource = beforeSteps !== rowSteps
    ? (beforeSteps > rowSteps ? before : row)
    : (keepBeforeText ? before : row)
  const richer: RenderMessage = {
    ...before,
    ...row,
    // 只要有一侧是**真卡**（不是按工具行猜的），合并结果就是真卡。
    // 否则猜的标记会一直粘着，缓存永远不肯收这张卡。
    ...(before.guessed === true && row.guessed === true ? { guessed: true } : { guessed: undefined }),
    // 缺轮号的一侧跟着另一侧补齐（与 coalesce 同一条规则）：标识客户是同一轮，
    // 不补的话下游认不出「这一行属于正在跑的第 98 轮」，过程卡的状态与秒表都会丢。
    ...(row.turn === undefined && before.turn !== undefined ? { turn: before.turn } : {}),
    ...(row.step === undefined && before.step !== undefined ? { step: before.step } : {}),
    ...(unionTools !== undefined && unionTools.length > 0 ? { tools: unionTools } : {}),
    ...(row.deliverables === undefined || row.deliverables.length === 0
      ? (before.deliverables !== undefined && before.deliverables.length > 0 ? { deliverables: before.deliverables } : {})
      : {}),
    ...(row.produced === undefined || row.produced.length === 0
      ? (before.produced !== undefined && before.produced.length > 0 ? { produced: before.produced } : {})
      : {}),
    // 计划是客户端折叠时才挂上去的（宿主的页窗口里常常没有 todo/write）：页那份缺了
    // 就留屏幕上这份，否则一换页胶囊就没了。
    ...((row.plan === undefined || row.plan.items.length === 0)
      ? (before.plan !== undefined && before.plan.items.length > 0 ? { plan: before.plan } : {})
      : {}),
    ...(row.durationMs === undefined && before.durationMs !== undefined ? { durationMs: before.durationMs } : {}),
    ...(before.failed === true || row.failed === true ? { failed: true } : {}),
    ...(before.maxTokens === true || row.maxTokens === true ? { maxTokens: true } : {}),
    // 跨度取并集：页把一轮切在中间时，两版各覆盖半截（半截行 1136 起、整回合行
    // 1137 起）。只让页那份说话会把起点的更早半截丢掉，搜索命中就落到一段没画的正文上。
    ...(Math.min(before.startSeq ?? before.seq, row.startSeq ?? row.seq) === (row.startSeq ?? row.seq)
      ? {}
      : { startSeq: Math.min(before.startSeq ?? before.seq, row.startSeq ?? row.seq) }),
    ...(Math.max(before.seq, row.seq) === row.seq ? {} : { seq: Math.max(before.seq, row.seq) }),
  }
  const content = richer as unknown as Record<string, unknown>
  for (const key of ['text', 'stepSeqs', 'stepTexts', 'flow'] as const) {
    if (contentSource[key] === undefined) delete content[key]
    else content[key] = contentSource[key]
  }
  // 思考与搜索索引是附属展示/索引信息：选中的内容侧缺了就用另一侧的，不能因
  // “选了更完整正文”把原有思考/搜索文本清空；但内容侧有值时必须整份跟随它。
  const fallbackSource = contentSource === before ? row : before
  for (const key of ['reasoning', 'searchText'] as const) {
    const primary = contentSource[key]
    const secondary = fallbackSource[key]
    const value = primary === undefined || (secondary !== undefined && secondary.length > primary.length)
      ? secondary
      : primary
    if (value === undefined) delete content[key]
    else content[key] = value
  }
  // 内容没变就复用屏幕上那个对象：React 的 memo 挡住整行重绘。
  return sameRowContent(before, richer) ? before : richer
}

/**
 * 同一个 id 的两版行：留跨度大、正文全的那份。
 *
 * 页（宿主的折叠窗口）会按"这一页到哪"把回合切在中间，同一份 assistant 内容因此可能
 * 以两种形状到达：只含第一步的半截行，和整回合行。它们不是"新/旧"，而是"全/缺"，
 * 取内容多的那份；工具按 callId 求并集，失败/截断标记任一为真即真，跨度取并集。
 */
function heavierRow(left: RenderMessage, right: RenderMessage): RenderMessage {
  const weight = (row: RenderMessage): number => {
    const flowLen = (row.flow ?? []).reduce((sum, part) => sum + ((part as { text?: string }).text ?? '').length, 0)
    return (row.stepSeqs?.length ?? 0) * 1_000_000 + flowLen + row.text.length + (row.reasoning ?? '').length
  }
  const leftSteps = left.stepSeqs?.length ?? 0
  const rightSteps = right.stepSeqs?.length ?? 0
  const heavy = leftSteps !== rightSteps
    ? (leftSteps > rightSteps ? left : right)
    : (weight(right) > weight(left) ? right : left)
  const light = heavy === left ? right : left
  const heavyTools = heavy.tools
  const tools = heavyTools === undefined
    ? light.tools
    : [...heavyTools, ...(light.tools ?? []).filter(old => !heavyTools.some(tool => tool.callId === old.callId))]
  const combined: RenderMessage = {
    ...light,
    ...heavy,
    seq: Math.max(left.seq, right.seq),
    ...(left.startSeq === undefined && right.startSeq === undefined
      ? {}
      : { startSeq: Math.min(left.startSeq ?? left.seq, right.startSeq ?? right.seq) }),
    ...(tools === undefined || tools.length === 0 ? {} : { tools }),
    ...(left.failed === true || right.failed === true ? { failed: true } : {}),
    ...(left.maxTokens === true || right.maxTokens === true ? { maxTokens: true } : {}),
  }
  // 与 mergeRows 同一不变量：内容字段必须整侧来自 heavy（步骤更多的版本），
  // 不能留下 light 的残片（旧的 `{...light,...heavy}` 会在 heavy 缺字段时混拼）。
  const merged = combined as unknown as Record<string, unknown>
  for (const key of ['text', 'stepSeqs', 'stepTexts', 'flow'] as const) {
    if (heavy[key] === undefined) delete merged[key]
    else merged[key] = heavy[key]
  }
  for (const key of ['reasoning', 'searchText'] as const) {
    const primary = heavy[key]
    const secondary = light[key]
    const value = primary === undefined || (secondary !== undefined && secondary.length > primary.length)
      ? secondary
      : primary
    if (value === undefined) delete merged[key]
    else merged[key] = value
  }
  return combined
}

/**
 * 两行"画出来"是否一致。只比会显示的字段，够了就复用对象。
 *
 * 比的是**合并后**的行，判据必须偏保守（宁可判"变了"多绘一次，也不要漏掉一次变化）。
 */
function sameRowContent(left: RenderMessage, right: RenderMessage): boolean {
  const toolKey = (row: RenderMessage): string => (row.tools ?? [])
    .map(tool => `${tool.callId}\u0002${tool.name}\u0002${tool.state}\u0002${tool.arguments ?? ''}\u0002${tool.view === undefined ? '' : JSON.stringify(tool.view)}`)
    .join('\u0002')
  const flowKey = (row: RenderMessage): string => (row.flow ?? [])
    .map(part => part.kind === 'tool' ? `c:${part.callId}` : `${part.kind}:${part.seq ?? ''}:${part.text}`)
    .join('\u0002')
  return left.id === right.id
    && left.kind === right.kind
    && left.text === right.text
    && left.reasoning === right.reasoning
    && left.seq === right.seq
    && left.time === right.time
    && left.turn === right.turn
    && left.step === right.step
    && left.pending === right.pending
    && left.failed === right.failed
    && left.maxTokens === right.maxTokens
    && left.durationMs === right.durationMs
    && left.turnStartAt === right.turnStartAt
    && left.firstSeenAt === right.firstSeenAt
    && left.startSeq === right.startSeq
    && flowKey(left) === flowKey(right)
    && toolKey(left) === toolKey(right)
    && JSON.stringify(left.deliverables ?? null) === JSON.stringify(right.deliverables ?? null)
    && (left.produced ?? []).join('\u0002') === (right.produced ?? []).join('\u0002')
    && JSON.stringify(left.images ?? null) === JSON.stringify(right.images ?? null)
    && JSON.stringify(left.files ?? null) === JSON.stringify(right.files ?? null)
    && JSON.stringify(left.plan ?? null) === JSON.stringify(right.plan ?? null)
    && JSON.stringify(left.usage ?? null) === JSON.stringify(right.usage ?? null)
    && left.toolSummary === right.toolSummary
    && left.searchText === right.searchText
    && (left.stepTexts ?? []).join('\u0002') === (right.stepTexts ?? []).join('\u0002')
    && (left.stepSeqs ?? []).join(',') === (right.stepSeqs ?? []).join(',')
}

/**
 * Rebuild the turn-tail rows a folded page did not carry.
 *
 *  The row is normally produced by {@link applyTurnEnd} while folding the live
 *  stream: `turn/end` brings the turn's final seq, and the delivery list is
 *  already in `state.presented`. A page served from the host's folded window, or
 *  a cached page whose turn ended while the tab was closed, arrives as ROWS —
 *  there is no `turn/end` left to fold, so a turn whose card is missing stays
 *  missing forever and the card the user just saw disappears on refresh.
 *
 *  Everything the card needs is in the rows themselves: the declared files in a
 *  `present` call's arguments, the output files in each write-ish call's
 *  arguments (or its diff view). So the surface can rebuild it — one row per
 *  completed turn that has something to report, right after that turn's last
 *  row. A turn still running is left alone: its card appears when the turn
 *  ends, exactly like a live one.
 *
 *  An existing report row is trusted only when it actually reports something:
 *  a row with no files renders as nothing, and such a row is what an older
 *  folded window leaves behind (it emitted the tail for its clock alone). Left
 *  alone, that empty row both hides the card and blocks this rebuild.
 */
export function ensureTurnTails(rows: readonly RenderMessage[], openTurn?: number): RenderMessage[] {
  const existingTail = new Map<number, RenderMessage>()
  const lastRowOfTurn = new Map<number, RenderMessage>()
  const running = new Set<number>()
  for (const row of rows) {
    if (isTurnTailRow(row)) {
      if (row.turn !== undefined) existingTail.set(row.turn, row)
      continue
    }
    if (row.turn === undefined) continue
    lastRowOfTurn.set(row.turn, row)
    for (const tool of row.tools ?? []) {
      if (tool.state === 'running') running.add(row.turn)
    }
  }
  // 正在跑的那一轮**绝不猜卡**（`openTurn` 由实时流给出，不靠任何推断）。
  //
  // 真机现场（2026-10-30）：会话明明还在跑，上面那张卡却写着
  // ✅完成、用时 1分45秒。原因就在这里：那一轮的工具都跑完了（没进 running 集合），
  // 但模型还在输出正文、turn/end 尚未出现；猜卡只认工具状态，于是把「工具跑完」
  // 当成了「这一轮完成」。判据必须来自**实时流的活跃轮次**，不能靠工具状态猜。
  const pending = [...lastRowOfTurn.keys()].filter(turn => (
    !running.has(turn)
    && !reportsAnything(existingTail.get(turn))
    && turn !== openTurn
  ))
  if (pending.length === 0) return [...rows]
  /** Rebuilt report row, keyed by turn (replaces the empty one in place, or is appended). */
  const rebuilt = new Map<number, RenderMessage>()
  /** Empty report rows whose turn has nothing to report after all: drop them. */
  const dropped = new Set<string>()
  for (const turn of pending) {
    const targets = rows.filter(row => row.turn === turn && !isTurnTailRow(row))
    const deliverables: TurnDeliverable[] = []
    const seen = new Set<string>()
    for (const row of targets) {
      for (const tool of row.tools ?? []) {
        for (const file of presentedFromArguments(tool)) {
          if (seen.has(file.path)) continue
          seen.add(file.path)
          deliverables.push(file)
        }
      }
    }
    const declared = new Set(deliverables.map(file => file.path))
    const produced = producedFilesOf(targets).filter(path => !declared.has(path))
    const existing = existingTail.get(turn)
    if (deliverables.length === 0 && produced.length === 0) {
      if (existing !== undefined) dropped.add(existing.id)
      continue
    }
    const anchor = existing ?? lastRowOfTurn.get(turn)
    if (anchor === undefined) continue
    rebuilt.set(turn, {
      ...anchor,
      id: turnTailId(turn),
      kind: 'turn',
      text: '',
      turn,
      // 这是"按工具行重建"的推测卡：有可能不完整，标记出来别让它进缓存。
      guessed: true,
      // 报告行不是某一步的行：把锚点行的 step 清掉。留着它的话，行 key 会退化成
      // `(turn, step)`，和锚点行撞成同一个 key —— React 遇到重复 key 的行为是
      // "可能重复或丢弃子节点"，真机表现就是卡片时有时无。
      step: undefined,
      // 原有行可能带着它自己的时钟（老窗口只有时长、没有清单）：留着，
      // 只把清单补上。
      ...(deliverables.length > 0 ? { deliverables } : {}),
      ...(produced.length > 0 ? { produced } : {}),
    })
  }
  if (rebuilt.size === 0 && dropped.size === 0) return [...rows]
  const out: RenderMessage[] = []
  for (const row of rows) {
    if (dropped.has(row.id)) continue
    const replacement = row.turn === undefined ? undefined : rebuilt.get(row.turn)
    if (isTurnTailRow(row)) {
      out.push(replacement ?? row)
      continue
    }
    out.push(row)
    if (row.turn !== undefined && lastRowOfTurn.get(row.turn) === row) {
      // Only append when the turn had no report row to replace.
      if (replacement !== undefined && existingTail.get(row.turn) === undefined) out.push(replacement)
    }
  }
  return out
}

function applyTurnEnd(state: FoldState, event: WireEvent): void {
  const data = isRecord(event.data) ? event.data : {}
  const turn = pickNumber(data['turn'])
  state.openTurn = undefined
  const reason = isRecord(data['reason']) ? data['reason'] : {}
  const failed = reason['kind'] === 'error'
  const maxTokens = reason['kind'] === 'max-tokens'

  // The anchor is the turn/start event's own time. It is usually in the window,
  // but a turn that ran for ten minutes has hundreds of events between its start
  // and the page cut, so the window (and the backfill peek behind it) never sees
  // it — and turn/end carries no duration, so the whole turn reports no elapsed
  // time. Fall back to the earliest row this turn produced: it is a few seconds
  // after the true start (the time to produce that first step) and always inside
  // the window, which turns "no clock at all" into "a clock that is a little
  // short". A known-approximate duration beats a blank one.
  //
  // 但"短一截"在真机上是可见的倒退：秒表一路数到 8分37秒，收工瞬间定格成 6分48秒
  // （窗口起点比真起点晚了 109 秒）。宿主的页面/`mobile.turnState` 带着真起点
  // （page.turnStartAt），客户端会把它种进 state.openTurnStart；只要这一轮是窗口里
  // 最新的那一轮，就用它定格 —— 这才是和桌面端一致的数字。旧回合的 turn/end
  // （翻页补读、乱序帧）不能拿它当锚点，否则会把旧回合的用时算成天文数字。
  const newestTurn = newestAssistantTurn(state)
  const anchored = turn === undefined ? undefined : state.turnStarts.get(turn)
  const external = turn !== undefined && newestTurn !== undefined && turn >= newestTurn ? state.openTurnStart : undefined
  const startedAt = anchored ?? external ?? (turn === undefined ? undefined : earliestTurnTime(state, turn))
  const durationMs = startedAt === undefined ? undefined : Math.max(0, event.time - startedAt)

  let targets: RenderMessage[]
  if (turn !== undefined) {
    targets = state.messages.filter(message => message.kind === 'assistant' && state.messageTurn.get(message.id) === turn)
  } else {
    targets = state.messages.filter(message => message.kind === 'assistant')
  }
  if (targets.length === 0) {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const candidate = state.messages[i]
      if (candidate !== undefined && candidate.kind === 'assistant') {
        targets = [candidate]
        break
      }
    }
  }
  // Turn ended abnormally? Only then are still-open calls genuinely interrupted.
  // A normal completion that still shows an open call means its `tool/result`
  // never reached this fold (a dropped frame, or a window rebuilt mid-turn) — the
  // work itself finished. Marking those `stopped` there is what made a finished
  // turn's head flip from 已完成 to 已中断 while the user watched, and flip back
  // to 已完成 on re-entering the session (the server-side fold has the results).
  const aborted = reason['kind'] !== undefined && reason['kind'] !== 'completed'
  // 记住这一轮的收工时刻：往上翻页补进来的行来自切口之前那一页，那里没有这条
  // turn/end，只有记住它才能把这些行补齐（否则同一轮里一半行有用时、一半没有）。
  if (turn !== undefined) state.turnEnds.set(turn, event.time)
  for (const message of targets) {
    const wasPending = message.pending === true
    // The desktop row's `stopped` state belongs to abandoned calls only.
    const openTools = (message.tools ?? []).some(tool => tool.state === 'running')
    const next: RenderMessage = {
      ...message,
      ...(openTools
        ? {
            tools: (message.tools ?? []).map(tool => tool.state === 'running'
              ? { ...tool, state: aborted ? 'stopped' as const : 'ok' as const }
              : tool),
          }
        : {}),
      ...(wasPending ? { pending: false } : {}),
      ...(failed ? { failed: true } : {}),
      ...(maxTokens ? { maxTokens: true } : {}),
      // The process head lives on the assistant row, so the turn's clock must
      // land there too — not only on the turn-tail row.
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(startedAt !== undefined ? { turnStartAt: startedAt } : {}),
      // Preserve each step's own final-event seq. Collapsing every message
      // onto turn/end makes same-turn ordering depend on arbitrary ids.
      time: event.time,
    }
    replaceMessage(state, message, next)
    retargetTurnStep(state, turnStepKeyOf(message), message, next)
  }

  const deliverables = turn === undefined ? undefined : state.presented.get(turn)
  const declared = new Set((deliverables ?? []).map(file => file.path))
  const produced = producedFilesOf(targets).filter(path => !declared.has(path))
  // The turn tail (the desktop's `turn-tail` node): what the turn cost and what
  // it handed back. Emitted only when there is something to report, and keyed by
  // turn so a replayed window replaces its row instead of stacking a new one.
  // 计时已经在过程组折叠头里（每一行都盖了 durationMs），尾巴只报"交回了什么"：
  // 没有交付物也没有产出文件时不生成尾巴行，免得每次回复后面挂个空壳。
  // 收工时手上的计划：未完成的项按宿主语义归一成已完成（这一轮结束了）。
  const planState = state.plan
  const planForTail = planState === undefined || planState.items.length === 0
    ? undefined
    : {
        items: planState.items.map(item => (item.status === 'in_progress'
          ? { ...item, status: 'completed' as const }
          : item)),
      }
  // 有文件、**或者**写过计划才出这条尾巴：计划也是「这一轮交回了什么」的一部分，
  // 而且是状态条收起之后唯一的计划入口。
  const hasReport = (deliverables?.length ?? 0) > 0 || produced.length > 0 || planForTail !== undefined
  if (!hasReport) return
  const tailId = turnTailId(turn)
  const tail: RenderMessage = {
    id: tailId,
    kind: 'turn',
    text: '',
    seq: event.seq,
    time: event.time,
    ...(turn !== undefined ? { turn } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(deliverables !== undefined ? { deliverables } : {}),
    ...(produced.length > 0 ? { produced } : {}),
    ...(planForTail === undefined ? {} : { plan: planForTail }),
  }
  const existingTail = state.byId.get(tailId)
  if (existingTail !== undefined) replaceMessage(state, existingTail, tail)
  else {
    state.messages.push(tail)
    state.byId.set(tailId, tail)
  }
}

/**
 * Fold a batch of session events into a renderable message list.
 *
 * @param events - events to apply, in any order (folded by ascending seq).
 * @param existing - the previously rendered list (live-stream incremental tail).
 * @returns messages sorted by seq.
 */
export function foldEvents(events: readonly WireEvent[], existing?: readonly RenderMessage[]): RenderMessage[] {
  return new EventFolder(existing).fold(events)
}

/**
 * The running turn's logged `turn/start` time (epoch ms) for a raw event
 * window, or undefined when the window's last turn boundary is a `turn/end`
 * (or there is no boundary at all). Folding consumes the boundary events,
 * so this scan runs on the raw window before folding. Desktop turn-clock
 * parity: the anchor restored here must equal the desktop timeline's open
 * turn start, so a mid-turn reload keeps the real elapsed time.
 */
export function lastOpenTurnStartTime(events: readonly WireEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const type = events[i]?.type
    if (type === 'turn/end') return undefined
    if (type === 'turn/start') return events[i]?.time
  }
  return undefined
}

/**
 * True for a user row the phone never paints: an injected (`source.kind`
 * anything but 'user') user/message, hidden by message-row.tsx's guard.
 * Mirrors that guard EXACTLY, so the coalescer's notion of "invisible" can
 * never drift from what is actually on screen; a future injected kind is
 * transparent for free.
 */
export function isInvisibleUserRow(message: Pick<RenderMessage, 'kind' | 'sourceKind'>): boolean {
  // 只有这四种**纯噪音**注入行是透明的：它们在屏幕上从不渲染（message-row 的守卫）。
  // 触发类唤醒消息（agent-message / subagent-settled / schedule / team-message / …）**不是**
  // 透明的 —— 它们要独立成行才能渲染成卡片；当成透明的话会被并进助手那一轮，正文被折进
  // 过程卡里（真机实测："消息卡片被纳入到了过程卡片中"，独立卡片根本不出现）。
  // 这张表与 message-row.tsx 的 TRIGGER_TITLES 互补：那边出的卡 = 这边不透明的行。
  return message.kind === 'user' && message.sourceKind !== undefined && message.sourceKind !== 'user'
    && !isTriggerSourceKind(message.sourceKind)
}

/**
 * 空态判据的「可见行」：`turn` 收尾行只给交付卡用（message-row 直接 return null）、
 * 不可见的注入 user 行也 return null —— 它们不算屏幕上有内容。空态 / 「加载更早」
 * 的判据要看这个，不能看 rows.length（隐藏行会让空会话既不显示空态、又挂着按钮）。
 */
export function hasVisibleChatRows(rows: readonly RenderMessage[]): boolean {
  return rows.some(row => row.kind !== 'turn' && !isInvisibleUserRow(row))
}

/**
 * 宿主唤醒消息的来源类型。与桌面端 ui-chat 的 turn-trigger.ts 同一张表：
 * 这些消息在手机端要出折叠卡（message-row.tsx），并且必须打断 assistant 折叠链。
 */
const TRIGGER_SOURCE_KINDS = new Set([
  'agent-message',
  'team-message',
  'subagent-settled',
  'webhook',
  'schedule',
  'tool-jobs',
  'cordis-host-runner',
  'goal',
])

/** True when this source kind is a wake message the mobile renders as its own card. */
export function isTriggerSourceKind(sourceKind: string): boolean {
  return TRIGGER_SOURCE_KINDS.has(sourceKind)
}

/**
 * 卡片标题。文案与桌面端 locale 的 message.trigger.* 一致。
 * 这张表是**唯一真源**：判"是否出卡"（message-row.tsx）与判"是否透明"
 * （上面的 isInvisibleUserRow）都读它，避免两份清单各自演化后漂移。
 */
const TRIGGER_TITLES: Record<string, string> = {
  'agent-message': '收到任务消息',
  'team-message': '收到团队消息',
  'subagent-settled': '子任务状态更新',
  'webhook': '收到外部事件',
  'schedule': '定时任务',
  'tool-jobs': '后台任务状态更新',
  'cordis-host-runner': '插件状态更新',
  'goal': '继续执行目标',
}

/** 唤醒消息卡的标题；非唤醒来源返回 undefined（调用方照旧不渲染、也不出卡）。 */
export function triggerTitleOf(sourceKind: string): string | undefined {
  return isTriggerSourceKind(sourceKind) ? TRIGGER_TITLES[sourceKind] : undefined
}

/**
 * 唤醒消息卡的**卡头符号**（emoji），与标题表一一对应。只用 emoji 11 及更早的字符，
 * 老机型不会显示成空方块。符号放在卡头的图标位，标题文字保持纯文本 —— 便于搜索、
 * 也不会让断言标题的用例跟着变。
 */
const TRIGGER_EMOJI: Record<string, string> = {
  'agent-message': '📨',
  'team-message': '👥',
  'subagent-settled': '🧩',
  'webhook': '🔔',
  'schedule': '⏰',
  'tool-jobs': '⚙️',
  'cordis-host-runner': '🔌',
  'goal': '🎯',
}

/** 唤醒消息卡卡头的符号；非唤醒来源返回 undefined。 */
export function triggerEmojiOf(sourceKind: string): string | undefined {
  return isTriggerSourceKind(sourceKind) ? TRIGGER_EMOJI[sourceKind] : undefined
}

﻿/**
 * Coalesce consecutive same-turn assistant rows into one turn message.
 *
 * A busy turn emits one `assistant/message` per model step (each step's
 * reasoning + text as its own message id). Without coalescing, a 15-row
 * history tail fills with a single turn's step rows and the real prior
 * conversation (user prompts, final answers with code fences) is pushed out
 * of the visible window — the phone looks like replies "lost their code
 * blocks" when the text was never rendered at all. Merging adjacent
 * same-turn assistant rows collapses N step rows into one turn message;
 * text / reasoning / tools concatenate in message order. Applied at the
 * surface state layer (ChatView), not inside the fold, so live and replay
 * folding stay byte-identical and row ids remain stable while streaming.
 *
 * Rows the UI hides are transparent to the chain: the host injects a
 * user/message between the steps of one turn (compact-checkpoint,
 * agent-instructions, skill-catalog, runtime-context), and those used to cut
 * a single turn into one process card per step. They are dropped from the
 * output while merging; a real user message still ends the turn.
 */


export function coalesceTurnMessages(
  messages: readonly RenderMessage[],
  openTurn?: number,
): RenderMessage[] {
  const out: RenderMessage[] = []
  for (const message of messages) {
    const previous = out.length > 0 ? out[out.length - 1] : undefined
    // The host injects a user/message BETWEEN the steps of one turn
    // (compact-checkpoint, agent-instructions, skill-catalog,
    // runtime-context — all with source.kind !== 'user'). They are hidden
    // on screen, yet they used to break the merge chain and split a single
    // turn into one process card per step (the three-card bug). They are
    // transparent: inside an assistant run they are dropped from the output
    // entirely (the show-system-messages switch is gone, so these rows can
    // never be displayed — dropping them is lossless). A REAL user message
    // (sourceKind 'user', or absent) still ends the turn.
    if (isInvisibleUserRow(message)) {
      if (previous !== undefined && previous.kind === 'assistant') continue
      out.push(message)
      continue
    }
    // 同一轮的两段（含「其中一段还不知道轮号」的情况）要合成一张过程卡。
    //
    // 真机现象：刚进一个正在跑的会话时，屏上有两条一模一样的过程卡，过一会儿才合成
    // 一条。原因是尾页折叠出来的那段带轮号（turn 42），而挂上 mux 之后实时折出来的
    // 那段还没经历 turn/start，turn 是 undefined —— 旧判据要求两边都有轮号且相等，
    // 于是同一轮被画了两次。这里把「缺轮号」当成「跟着上一条走」。
    const mergeableByTurn = previous !== undefined
      && previous.kind === 'assistant' && message.kind === 'assistant'
      // 合并判据（三条，任一成立即同一轮）：
      //  ①两边都有轮号且相等；
      //  ②有一边缺轮号，但两条是**同一条消息**（id 相同）；
      //  ③有一边缺轮号，但**step 相同** —— 这一条是 2026-10-29 真机补上的：
      //    尾页每步一行（turn 98 step 1..5），实时流折出来的那行轮号常常还没补上、
      //    id 又是另一套（页面行 id ≠ 流式行 id），于是同一个 step 被画成两张过程卡。
      //    step 是「本轮第几步」，比 id 稳，也不会误合并两个都没有轮号的不同消息
      //    （那种情况 step 也没有或不等）。
      && (
        (previous.turn !== undefined && message.turn !== undefined && previous.turn === message.turn)
        || ((previous.turn === undefined || message.turn === undefined) && previous.id === message.id)
        || ((previous.turn === undefined || message.turn === undefined)
          && previous.step !== undefined && message.step !== undefined
          && previous.step === message.step)
      )
    if (mergeableByTurn) {
      // 同轮同文：一次重试 / 一次分片重放会让同一轮出现两段一模一样的正文。
      // 这时只把工具并进来，正文别再拼一遍（否则一张卡里同一段话说两次）。
      // 阈值 16 字：太短的「好」「继续」在多步里重复是正常内容，不能吞。
      const previousText = previous.text.replace(/\s+/g, ' ').trim()
      const messageText = message.text.replace(/\s+/g, ' ').trim()
      const sameTurnSameText = previous.turn !== undefined
        && previous.turn === message.turn
        && previousText.length >= 16
        && previousText === messageText
      if (sameTurnSameText) {
        out[out.length - 1] = mergeRows(previous, { ...message, text: '' })
        continue
      }
      const merged: RenderMessage = {
        ...previous,
        // 缺轮号的那一段跟着上一条走，下游（过程条状态判据）才读得到轮号。
        ...((previous.turn === undefined && message.turn !== undefined) ? { turn: message.turn } : {}),
        ...((previous.turnStartAt === undefined && message.turnStartAt !== undefined) ? { turnStartAt: message.turnStartAt } : {}),
        // Step texts join on a blank line: each step is its own markdown
        // paragraph run, and while the turn is still streaming the merged
        // row stays pending — the blank line lets parseStreamPrefix close
        // the finished steps as real <p> blocks instead of forcing the whole
        // turn into the plain-text preview.
        text: previous.text + (previous.text !== '' && message.text !== '' ? '\n\n' : '') + message.text,
        ...(previous.reasoning !== undefined || message.reasoning !== undefined
          ? { reasoning: (previous.reasoning ?? '') + ((previous.reasoning ?? '') !== '' && (message.reasoning ?? '') !== '' ? '\n\n' : '') + (message.reasoning ?? '') }
          : {}),
        ...(previous.tools !== undefined || message.tools !== undefined
          ? { tools: [...(previous.tools ?? []), ...(message.tools ?? [])] }
          : {}),
        ...(previous.flow !== undefined || message.flow !== undefined
          ? { flow: mergeFlows(flowWithSeq(previous.flow, previous.seq), flowWithSeq(message.flow, message.seq)) }
          : {}),
        // Tool summaries merge by name instead of the latest step
        // overwriting earlier steps ("使用 bash" must survive "使用 read").
        ...(previous.toolSummary !== undefined || message.toolSummary !== undefined
          ? { toolSummary: mergeToolSummary(previous.toolSummary, message.toolSummary) }
          : {}),
        // The merge widens the row's seq span: keep the FIRST row's seq as
        // startSeq so older-page loading can page strictly before the whole
        // turn (see RenderMessage.startSeq).
        startSeq: previous.startSeq ?? previous.seq,
        seq: message.seq,
        stepSeqs: [...(previous.stepSeqs ?? [previous.startSeq ?? previous.seq]), message.seq],
        stepTexts: [...(previous.stepTexts ?? [previous.text]), message.text],
        // 合并行也要合并「搜索索引里那份正文」：只保留 previous 那段，命中片段落在
        // 后一步时会匹配不上，定位就退到按 seq 撞行（真机表现：跳到空白段）。
        ...(previous.searchText !== undefined || message.searchText !== undefined
          ? { searchText: [previous.searchText ?? '', message.searchText ?? ''].filter(part => part !== '').join('\n') }
          : {}),
        time: message.time,
        // The latest row's status wins: a finalized step (no pending flag)
        // clears the merged row's pending — an interrupted turn (every row
        // still pending) keeps the streaming shape. failed propagates once
        // set: a failed step never un-fails the turn.
        pending: message.pending === true,
        ...(message.failed === true ? { failed: true } : {}),
        ...(message.maxTokens === true ? { maxTokens: true } : {}),
        ...(message.usage !== undefined ? { usage: message.usage } : {}),
        // The turn clock rides the row: keep the FIRST row's start anchor and
        // whichever step carries the settled duration (turn/end stamps every row
        // of the turn, so the merged row sees both sides).
        ...(previous.turnStartAt !== undefined || message.turnStartAt !== undefined
          ? { turnStartAt: previous.turnStartAt ?? message.turnStartAt }
          : {}),
        ...(previous.durationMs !== undefined || message.durationMs !== undefined
          ? { durationMs: message.durationMs ?? previous.durationMs }
          : {}),
        ...(previous.firstSeenAt !== undefined || message.firstSeenAt !== undefined
          ? { firstSeenAt: previous.firstSeenAt ?? message.firstSeenAt }
          : {}),
      }
      out[out.length - 1] = merged
    } else {
      out.push(message)
    }
  }
  return mergeProcessCardsByTurn(out, openTurn)
}

/**
 * 同一轮里「隔了一条用户消息的两段」不要各画一张过程卡。
 *
 * 真机证据（2026-10-30，turn 147）：
 * ```
 * 23: assistant turn=147 step=1  text=0     tools=39
 * 24: turn(本轮报告卡)        turn=147
 * 25: user                    text=251      ← 回合中途插进来的用户消息
 * 26: assistant turn=147 step=40 text=1489  tools=39   ← 和 23 是同一批工具
 * ```
 * 宿主在同一个 turn 内插入一条用户消息之后继续跑，产出落在新的 step 上 —— 两段之间
 * 有真的用户行，`coalesceTurnMessages` 拒绝合并是对的（插话必须把内容切开），于是屏幕
 * 上出现两张过程卡，而它们列的是同一批 39 个工具。用户看到的就是「同一轮多条过程条」。
 *
 * 修法：同轮跨段时，后面那段只保留自己新增的工具/工具流；已经在前一段展示过的
 * （按 callId 认）不再重复。正文与思考过程不动 —— 那是这两段真正的区别。
 */
export function mergeProcessCardsByTurn(
  source: readonly RenderMessage[],
  openTurn?: number,
): RenderMessage[] {
  // 同一轮的步骤**统一挂在本轮第一段**上，后段只留正文/思考。
  //
  // 真机证据（2026-10-30，turn 147）：
  // ```
  // 23: assistant turn=147 step=1  text=0     tools=39   ← 第一张卡
  // 24: turn(本轮报告卡)        turn=147
  // 25: user                    text=251                ← 回合中途插话
  // 26: assistant turn=147 step=40 text=1489  tools=39   ← 第二张卡，同一批工具
  // ```
  // 两段之间有真的用户行，`coalesceTurnMessages` 不能合并（插话必须切开内容），于是
  // 屏幕上两张卡，列的还是同一批步骤。判据摆在这里：**过程卡是"这一轮做了什么"的
  // 汇总，按 turn 归属，不按行归属** —— 所以同轮所有步骤都归第一段，后段不再画卡。
  // 先给「缺轮号」的助手行补轮号：缓存页/实时折出来的行偶尔没有 turn，而按轮去重的
  // 判据只认 turn —— 补不上就会出现「两张卡、列同一批步骤」（真机：进会话瞬间缓存那一份
  // 与前一份并存）。补的规则保守：中间没有用户行插进来，就沿用上一条助手行的轮号。
  // 段内已经有助手行时，turn 行（过程条卡）并进去、不再单独画一张：
  // 2026-11-16 真机 —— 同一次提问下宿主开了 turn 12（收工）与 turn 13（续跑），中间没有
  // 用户消息，两个 turn 各有一条卡行，屏幕上就是两条过程条（51 次 / 56 次工具调用）。
  // 卡的内容本来就在助手行的 tools/flow 里（段内合并后是整段），卡行只是多余的第二张。

  const withTurn: RenderMessage[] = source.slice()
  let carryTurn: number | undefined
  for (let i = 0; i < withTurn.length; i += 1) {
    const row = withTurn[i]!
    if (row.kind === 'user') { carryTurn = undefined; continue }
    if (row.kind !== 'assistant') continue
    if (row.turn !== undefined) { carryTurn = row.turn; continue }
    // 流式行在 turn/start 还没到、或窗口从回合中间开始时没有轮号。
    // 这时如果知道「哪一轮正在跑」（openTurn，来自实时流），就把它归到那一轮 ——
    // 否则过程信息配不到任何行，屏幕上就只剩正文和左侧时间（真机 2026-10-31 08:13）。
    if (carryTurn !== undefined) {
      withTurn[i] = { ...row, turn: carryTurn }
      continue
    }
    if (openTurn !== undefined && row.pending === true) withTurn[i] = { ...row, turn: openTurn }
  }
  // 末尾还没轮号、但确实是"这一轮在输出"的行，同样归到 openTurn。
  if (openTurn !== undefined) {
    for (let i = withTurn.length - 1; i >= 0; i -= 1) {
      const row = withTurn[i]!
      if (row.kind === 'user') break
      if (row.kind !== 'assistant') continue
      if (row.turn !== undefined) break
      withTurn[i] = { ...row, turn: openTurn }
    }
  }
  const messages = withTurn

  const firstByTurn = new Map<number, number>()
  const laterTools = new Map<number, ToolCallInfo[]>()
  const laterFlow = new Map<number, FlowPart[]>()
  const laterReasoning = new Map<number, string>()
  const laterSummary = new Map<number, string>()
  messages.forEach((row, index) => {
    if (row.kind !== 'assistant' || row.turn === undefined) return
    if (!firstByTurn.has(row.turn)) {
      firstByTurn.set(row.turn, index)
      return
    }
    if (row.tools !== undefined) laterTools.set(row.turn, [...(laterTools.get(row.turn) ?? []), ...row.tools])
    // 流里的「工具」和「思考」都属于过程卡的内容；只剩它们时卡照样会画出来。
    if (row.flow !== undefined) {
      laterFlow.set(row.turn, [...(laterFlow.get(row.turn) ?? []), ...row.flow.filter(part => part.kind === 'tool' || part.kind === 'reasoning')])
    }
    // 思考也算「这一轮做过什么」：卡头会写「深度思考 N 行」。后段只剩思考时，
    // 它照样会画出第二张卡（实测 d977：4 个分裂回合的第二段 tools=0 但仍有思考）。
    if (row.reasoning !== undefined && row.reasoning !== '') {
      laterReasoning.set(row.turn, [laterReasoning.get(row.turn) ?? '', row.reasoning].filter(part => part !== '').join('\n\n'))
    }
    if (row.toolSummary !== undefined) laterSummary.set(row.turn, row.toolSummary)
  })
  if (laterTools.size === 0 && laterFlow.size === 0 && laterReasoning.size === 0) return messages.slice()

  return messages.map((row, index) => {
    if (row.kind !== 'assistant' || row.turn === undefined) return row
    const first = firstByTurn.get(row.turn)
    if (first === index) {
      const seen = new Set((row.tools ?? []).map(tool => tool.callId))
      const extra = (laterTools.get(row.turn) ?? []).filter(tool => !seen.has(tool.callId))
      const tools = [...(row.tools ?? []), ...extra]
      const seenFlow = new Set((row.flow ?? []).filter(part => part.kind === 'tool').map(part => part.callId))
      const extraFlow = (laterFlow.get(row.turn) ?? []).filter(part => part.kind !== 'tool' || !seenFlow.has(part.callId))
      const flow = [...(row.flow ?? []), ...extraFlow]
      const extraReasoning = laterReasoning.get(row.turn)
      const reasoning = [row.reasoning ?? '', extraReasoning ?? ''].filter(part => part !== '').join('\n\n')
      const toolSummary = row.toolSummary ?? laterSummary.get(row.turn)
      return {
        ...row,
        ...(tools.length === 0 ? {} : { tools }),
        ...(flow.length === 0 ? {} : { flow }),
        ...(reasoning === '' ? {} : { reasoning }),
        ...(toolSummary === undefined ? {} : { toolSummary }),
      }
    }
    // 后段：工具、思考、工具摘要都上提之后，它只剩正文——卡不再画。
    // （toolSummary 自身也会让卡渲染出一行「用时 X▸」，实测 turn 9 / 17 就是这么多出
    //   两张卡的：后段 tools=0、reasoning=0，但 toolSummary 还在。）
    const flow = row.flow?.filter(part => part.kind === 'text')
    const { toolSummary: _hoistedSummary, ...rest } = row
    return {
      ...rest,
      processCardOwner: false,
      ...(row.tools === undefined ? {} : { tools: [] }),
      ...(flow === undefined ? {} : { flow }),
      ...(row.reasoning === undefined ? {} : { reasoning: '' }),
    }
  })
}

/**
 * Incremental folder for one message stream. Live chat folds one event at a
 * time; rebuilding the five index maps by scanning every message per event
 * made that path O(n) per event (O(n * events) per turn). A folder keeps the
 * indexes alive across folds, applies each event in O(1) map operations, and
 * returns the previous snapshot identity unchanged when nothing applied, so
 * React skips the re-render entirely. Replayed events are no-ops: the maxSeq
 * watermark advanced by the first application skips them, which also makes a
 * double-invoked React state updater harmless.
 */
export class EventFolder {
  private state: FoldState
  private snapshotList: RenderMessage[] | undefined
  /**
   * 上一批里被水位跳过的帧数（`seq-domain` 体检用）。
   *
   * 冷启动首屏跳帧是正常的（页已经包含那些事件）；异常的是**跳了帧却还是缺行**
   * 或者水位比行尾还低 —— 那才是同一批事件被折两遍、同一轮出现两条过程条的源头。
   */
  lastFoldSkipped = 0

  /**
   * @param initial - seed rows (history tail load); omit for an empty stream.
   * @param watermark - explicit event-seq watermark: every event at or below
   * it is skipped as already applied. Restoring a window from host-folded
   * rows passes the window's event watermark (see createState) so a replayed
   * live frame can never double-apply below it.
   */
  constructor(initial?: readonly RenderMessage[], watermark?: number) {
    this.state = createState(initial, watermark)
  }

  /** Event-seq watermark after the folds applied so far (readers use it to
   *  hand a restored window its true replay floor). */
  get lastSeq(): number {
    return this.state.maxSeq
  }

  /** Fold one batch incrementally; returns the current snapshot list. */
  fold(events: readonly WireEvent[]): RenderMessage[] {
    const sorted = [...events].sort((a, b) => a.seq - b.seq)
    // Watermark snapshot taken BEFORE this batch: everything at or below it
    // was already applied by an earlier fold (replay from the poll fallback
    // or a double-invoked React updater). Events above it all apply — even
    // several sharing one seq within the batch — so a merged frame that
    // legally carries multiple events of the same seq loses none of them
    // (the old check read the live maxSeq, so the batch's second same-seq
    // event was skipped as if it were a replay).
    const floor = this.state.maxSeq
    let applied = false
    let skipped = 0
    for (const event of sorted) {
      if (event.seq <= floor) {
        skipped += 1
        continue
      }
      applyEvent(this.state, event)
      applied = true
    }
    this.lastFoldSkipped = skipped
    if (!applied && this.snapshotList !== undefined) return this.snapshotList
    this.snapshotList = snapshotOf(this.state)
    return this.snapshotList
  }

  /**
   * Replace the whole stream (history reload / session switch).
   *
   * The turn-start anchors survive: `turn/end` carries no duration, so dropping
   * them would make every turn in the rebuilt window report no elapsed time.
   * `seed` is also how a row-cap trim rewrites the window, which happens mid-turn
   * on a long session — anchors are a couple of numbers, keeping them is free.
   */
  seed(messages: readonly RenderMessage[]): void {
    const anchors = this.state.turnStarts
    const openStart = this.state.openTurnStart
    this.state = createState(messages)
    for (const [turn, startedAt] of anchors) {
      if (!this.state.turnStarts.has(turn)) this.state.turnStarts.set(turn, startedAt)
    }
    if (openStart !== undefined) this.state.openTurnStart = openStart
    this.snapshotList = undefined
  }

  /** Prepend an older history page (exact seam; no overlapping seqs). */
  prepend(older: readonly RenderMessage[]): void {
    // 宿主按消息切页，跨切口的那条消息会同时落在两页里（它不会把一条消息劈成两半）。
    // 直接拼就成了两份同 id 的行：窗口里那份已经被 turn/end 重写过（时间戳改成收工
    // 时刻、带上用时），拼进来这份是切口之前的原样（没有用时），于是同一条回答在手机
    // 上出现两次、其中一次没有秒表——实测某会话 118 行里 37 个 id 各两份。
    // 保留窗口里已有的那份：它是最新的。
    const known = new Set(this.state.messages.map(message => message.id))
    const unique: RenderMessage[] = []
    for (const message of older) {
      if (known.has(message.id)) continue
      known.add(message.id)
      unique.push(message)
    }
    if (unique.length === 0) return
    // 补进来的行属于切口之前那一页，那一页没有这一轮的 turn/end：同一轮里前面那些行
    // 于是既没有用时、时间戳也停在每一步的时刻，和后面那些行对不上。收工时刻已经记
    // 在 turnEnds 里，按它补齐（与整页重折的结果一致）。
    const settled = unique.map(message => {
      const turn = message.kind === 'assistant' ? message.turn : undefined
      const endedAt = turn === undefined ? undefined : this.state.turnEnds.get(turn)
      if (turn === undefined || endedAt === undefined) return message
      const startedAt = this.state.turnStarts.get(turn) ?? message.turnStartAt ?? message.time
      return {
        ...message,
        time: endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        turnStartAt: startedAt,
      }
    })
    const anchors = this.state.turnStarts
    const ends = this.state.turnEnds
    const openStart = this.state.openTurnStart
    this.state = createState([...settled, ...this.state.messages])
    for (const [turn, startedAt] of anchors) {
      if (!this.state.turnStarts.has(turn)) this.state.turnStarts.set(turn, startedAt)
    }
    for (const [turn, endedAt] of ends) {
      if (!this.state.turnEnds.has(turn)) this.state.turnEnds.set(turn, endedAt)
    }
    if (openStart !== undefined) this.state.openTurnStart = openStart
    this.snapshotList = undefined
  }

  /**
   * 记下宿主播报的「当前这一轮从什么时候开始」。
   *
   * 窗口里找不到 turn/start 时，收工定格只能用窗口最早一行当锚点，于是秒表在
   * 收工那一刻往回跳（真机 8分37秒 → 6分48秒）。宿主页面自带真起点
   * （`mobile.readChat` 的 page.turnStartAt / `mobile.turnState`），传进来即可。
   * 只对窗口里最新那一轮生效，见 applyTurnEnd。
   */
  noteOpenTurnStart(at: number | undefined): void {
    if (at === undefined || !Number.isFinite(at)) return
    if (this.state.openTurnStart === at) return
    this.state.openTurnStart = at
    this.snapshotList = undefined
  }

  /** 宿主说这一轮收工了：把外部锚点丢掉，别再拿去定格下一轮。 */
  clearOpenTurnStart(): void {
    if (this.state.openTurnStart === undefined) return
    this.state.openTurnStart = undefined
    this.snapshotList = undefined
  }

  /**
   * 按轮号记下一个窗口里看不到的起点（宿主从日志里翻出来的真 turn/start 时间）。
   *
   * 比 {@link noteOpenTurnStart} 更准：一次折叠里可能先后收工好几轮（旧轮的 turn/end
   * 先到），单值的"当前轮锚点"会被早收工的那一轮先吃掉。有轮号就直接按轮号存。
   */
  noteTurnStart(turn: number, at: number | undefined): void {
    if (at === undefined || !Number.isFinite(at) || !Number.isFinite(turn)) return
    if (this.state.turnStarts.has(turn)) return
    this.state.turnStarts.set(turn, at)
    this.snapshotList = undefined
  }

  /**
   * Carry turn-start anchors over from a folder this one replaces.
   *
   * A window is rebuilt from a fresh page whenever the two no longer join, and
   * that page is cut at a message boundary — the turn/start of the turn owning
   * its first message sits outside it. The rebuilt folder would therefore forget
   * every anchor the old one had, and since turn/end carries no duration, the
   * turns in that window lose their elapsed time. Anchors are tiny and never
   * wrong (a turn starts once), so the replacement inherits them.
   */
  adoptAnchors(from: EventFolder): void {
    for (const [turn, startedAt] of from.state.turnStarts) {
      if (!this.state.turnStarts.has(turn)) this.state.turnStarts.set(turn, startedAt)
    }
    for (const [turn, endedAt] of from.state.turnEnds) {
      if (!this.state.turnEnds.has(turn)) this.state.turnEnds.set(turn, endedAt)
    }
    if (from.state.openTurnStart !== undefined && this.state.openTurnStart === undefined) {
      this.state.openTurnStart = from.state.openTurnStart
    }
    // Durations already stamped on the inherited rows stay valid as well: the
    // rows themselves are replaced, so re-derive their clock from the anchors.
    this.snapshotList = undefined
  }

  /** Current snapshot list; a fresh copy whenever the folder changed. */
  snapshot(): RenderMessage[] {
    if (this.snapshotList !== undefined) return this.snapshotList
    this.snapshotList = snapshotOf(this.state)
    return this.snapshotList
  }
}

/** Copy the folder's rows and keep them seq-ordered (skips re-sorting the common ordered case). */
function snapshotOf(state: FoldState): RenderMessage[] {
  const out = [...state.messages]
  let ordered = true
  for (let index = 1; index < out.length; index += 1) {
    const prev = out[index - 1]!
    const current = out[index]!
    if (prev.seq > current.seq) {
      ordered = false
      break
    }
  }
  // Array.sort is stable: equal-seq rows keep their event insertion order.
  return ordered ? out : out.sort((a, b) => a.seq - b.seq)
}

/**
 * 同一轮只留一行：渲染后同 turn 出现两份就是异常（2026-11-16 冷启动真机两次复现）。
 *
 * 两次现场：
 * ① 一张绿点「33 次工具调用 · 改 5 个文件 / 13:44」，一张红点「15 次 · 65分58秒」；
 * ② 两张**都是绿点**、标题都叫「成了」：「33 次 · 13:44」与「17 次 · 14:45」。
 *
 * 共同点：两份的 id、seq 区间、turn+step 全对不上（一份是整轮，一份是窗口里的半截），
 * 因此 dedupeSameStep（turn+step）、collapseDuplicateRows（共享 callId / seq 重叠）、
 * dedupeById（同 id）三道都认不出。渲染后一轮本就只有一行（coalesceTurnMessages 的
 * 契约），所以这里**不看状态、不看 seq**，同 turn 直接收成一行。
 *
 * 合并口径：状态与时间取「已收工」那份（它是最终态；两份都收工时取更全的），
 * 内容（工具、正文、交付物）取两者更全的；最终态是收工时，并进来的 running 工具
 * 统一落成 ok（否则行仍被判成在跑，红点与秒表都不消失）。
 *
 * @param rows - 渲染后的行
 * @returns 收敛后的行，以及每轮被收掉的明细（供诊断上报）
 */
export interface TurnDuplicateDetail {
  /** 被收掉的轮号。 */
  turn: number
  /** 参与合并的行 id（第一份在前）。 */
  ids: string[]
  /** 各份的工具调用数（与 ids 同序）。 */
  tools: number[]
  /** 各份是否仍在跑（与 ids 同序）。 */
  running: boolean[]
}

/**
 * 只让**最近几轮**保留过程条卡（2026-11-16 真机：冷启动一屏 8 张过程条）。
 *
 * 现场：缓存/首屏那次提交带进来 70 多行、横跨 4000 多个 seq（真机实测 rawSpan=4123..8832），
 * 覆盖 8 个轮次；`mergeProcessCardsByTurn` 按设计给**每一轮**的第一段挂一张卡，于是屏幕上
 * 是一排「成了 51 次工具调用 / 运行命令 · …」。历史轮"做过什么"由它的正文承担，过程条卡
 * 只对"最后两轮"有意义（上一轮刚落地、当前轮在跑）。
 *
 * @param rows - 渲染后的行。
 * @param keepTurns - 保留卡的最近轮数。
 * @returns 更早的轮次 `processCardOwner: false`（不画卡），其余原样。
 */
export function hideHistoricalProcessCards(
  rows: readonly RenderMessage[],
  keepTurns = 2,
): RenderMessage[] {
  // 一段里「续跑」出来的前一个 turn 不画卡：两次用户消息之间，宿主可能先收工一个 turn
  // 再开一个 turn 接着干（2026-11-16 真机：turn 12 收工 + turn 13 续跑，中间没有用户消息），
  // 两行各画一张卡 → 屏幕上两条「成了 51 次 / 56 次工具调用」。行不合并（正文、秒表、状态各归各），
  // 只让续跑那一段画卡：卡说的是「这一次提问现在做到哪」。
  //
  // 只认紧邻的续跑（后一段 turn = 前一段 + 1 且前一段已收工），不碰「同段两条独立回答 /
  // 同 turn 的两次出现」—— 那些各有各的卡，是既有契约（有用例守着）。
  const hidden = new Set<string>()
  let segment: readonly RenderMessage[] = []
  const settle = (): void => {
    for (let i = 1; i < segment.length; i += 1) {
      const prev = segment[i - 1]!
      const next = segment[i]!
      if (prev.turn === undefined || next.turn === undefined) continue
      if (next.turn !== prev.turn + 1) continue
      if (prev.durationMs === undefined) continue
      hidden.add(prev.id)
    }
    segment = []
  }
  for (const row of rows) {
    if (row.kind === 'user') { settle(); continue }
    if (row.kind === 'assistant') segment = [...segment, row]
  }
  settle()
  // 再收敛到最近 keepTurns 轮：更早的轮次挂着卡，屏幕上就是一排「过程条」。
  const recentTurns = new Set([...new Set(rows
    .filter(row => row.kind === 'assistant' && row.turn !== undefined)
    .map(row => row.turn!))].sort((left, right) => right - left).slice(0, keepTurns))
  let changed = false
  const out = rows.map(row => {
    if (row.kind !== 'assistant' || row.turn === undefined) return row
    if (row.processCardOwner === false) return row
    if (hidden.has(row.id) || !recentTurns.has(row.turn)) {
      changed = true
      return { ...row, processCardOwner: false }
    }
    return row
  })
  return changed ? out : rows as RenderMessage[]
}
export function mergeSameTurnRows(rows: readonly RenderMessage[]): {
  rows: RenderMessage[]
  merged: TurnDuplicateDetail[]
} {
  const runningOf = (row: RenderMessage): boolean =>
    (row.tools ?? []).some(tool => tool.state === 'running')
  const keptAt = new Map<number, number>()
  const out: RenderMessage[] = []
  const merged: TurnDuplicateDetail[] = []
  for (const row of rows) {
    const turn = row.kind === 'assistant' ? row.turn : undefined
    if (turn === undefined) {
      out.push(row)
      continue
    }
    const at = keptAt.get(turn)
    if (at === undefined) {
      keptAt.set(turn, out.length)
      out.push(row)
      continue
    }
    const before = out[at]!
    // 只收「两份都带过程」的形态：没有工具调用的多条助手消息同轮并存是**合法**的
    // （突发消息、插话后的多段回答），合掉就是丢正文。真机两份都是带工具的过程条。
    if ((before.tools ?? []).length === 0 || (row.tools ?? []).length === 0) {
      out.push(row)
      continue
    }
    const beforeRunning = runningOf(before)
    const rowRunning = runningOf(row)
    // 「收工」那份当 newer（状态、时间以它为准）；两份同态时取更全的当 newer。
    const kept = beforeRunning === rowRunning ? heavierRow(before, row) : rowRunning ? before : row
    const extra = kept === before ? row : before
    const combined = mergeRows(extra, kept)
    const settled = !runningOf(kept)
    out[at] = settled && runningOf(combined)
      ? {
          ...combined,
          tools: (combined.tools ?? []).map(tool => (tool.state === 'running' ? { ...tool, state: 'ok' as const } : tool)),
        }
      : combined
    const detail = merged.find(item => item.turn === turn)
    if (detail === undefined) {
      merged.push({
        turn,
        ids: [String(before.id), String(row.id)],
        tools: [(before.tools ?? []).length, (row.tools ?? []).length],
        running: [beforeRunning, rowRunning],
      })
    } else {
      detail.ids.push(String(row.id))
      detail.tools.push((row.tools ?? []).length)
      detail.running.push(rowRunning)
    }
  }
  return { rows: out, merged }
}

/**
 * Fold a page of raw rows into what the view paints.
 *
 * `allowGuessedTails=false` keeps only report cards backed by a real
 * `turn/end` in the page: guessing a card while paging history makes it appear
 * and then change seconds later (the card "flashes"). `openTurn` lets rows
 * without a turn join the running turn and keeps that turn's card unguessed.
 *
 * @param rows - raw rows from the host page or fold.
 * @param allowGuessedTails - whether tool rows may guess a report card.
 * @param openTurn - the turn currently running, if any.
 * @returns folded rows ready to render.
 */
export function renderRows(
  rows: readonly RenderMessage[],
  allowGuessedTails = true,
  openTurn?: number,
): RenderMessage[] {
  const folded = coalesceTurnMessages(rows, openTurn)
  return allowGuessedTails ? ensureTurnTails(folded, openTurn) : folded
}
