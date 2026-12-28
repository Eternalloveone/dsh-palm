/** Derive one status frame, then feed the state machine in lease priority order. */
import { changedFrom } from '../render/row-change.ts'
import type { TodoSnapshot } from '../render/messages.ts'
import type { JobView } from '../../api-proxy-types.ts'
import type { QueueItemView } from '../api.ts'
import {
  sessionStatusReducer, sweepExpired,
  type SessionStatus, type StatusEvent,
} from './session-status.ts'

/** 一帧状态快照（喂状态机的全部输入）。 */
export interface StatusFrame {
  running: boolean
  /** 这一轮里出现过的最大 step（过程条头只显示用时，不显示步序）。 */
  turnStep: number | undefined
  /** 新近 8 行里最大的 `time`：判断这一轮是不是卡住了。 */
  lastActivityAt: number | undefined
  queueItems: readonly QueueItemView[]
  goal: unknown
  goalBusy: boolean
  todo: TodoSnapshot | undefined
  jobs: readonly JobView[]
  subagents: readonly unknown[]
  /** 喂给状态机的轮号（帧里没有时的兜底，可以是 undefined）。 */
  turnNo: number | undefined
}

/** 参与投影的最小行形状（只读这几个字段，不绑死 RenderMessage）。 */
export interface StatusRow {
  turn?: number
  step?: number
  time?: number
}

export interface StatusFrameInput {
  running: boolean
  /** 帧里报告的轮号。 */
  runningTurn: number | undefined
  messages: readonly StatusRow[]
  /** **未合并**的原始行（合并后的一步卡只留第一步的 step，拿它数步序永远是 1）。 */
  rawRows: readonly StatusRow[]
  queueItems: readonly QueueItemView[]
  goal: unknown
  goalBusy: boolean
  todo: TodoSnapshot | undefined
  jobs: readonly JobView[]
  subagents: readonly unknown[]
}

function maxStep(previous: number | undefined, row: StatusRow, turn: number): number | undefined {
  if (row.turn !== turn || row.step === undefined) return previous
  return previous === undefined ? row.step : Math.max(previous, row.step)
}

/** The last step may be rewritten or removed. Save both it and the preceding maximum. */
export function createStepReader() {
  let last: { rows: readonly StatusRow[]; turn: number; prefix?: number; max?: number } | undefined
  return (rows: readonly StatusRow[], turn: number): number | undefined => {
    const from = last?.turn === turn ? changedFrom(last.rows, rows) : undefined
    let prefix: number | undefined
    let start = 0
    if (last && from !== undefined && from >= last.rows.length - 1 && rows.length >= last.rows.length) {
      if (rows === last.rows) return last.max
      start = Math.min(from, Math.max(0, rows.length - 1))
      prefix = start === last.rows.length ? last.max : last.prefix
    }
    for (let i = start; i < rows.length - 1; i++) prefix = maxStep(prefix, rows[i]!, turn)
    const max = rows.length ? maxStep(prefix, rows.at(-1)!, turn) : undefined
    last = { rows, turn, prefix, max }
    return max
  }
}

export function deriveStatusFrame(input: StatusFrameInput, readStep = createStepReader()): StatusFrame {
  const { running, runningTurn, messages, rawRows, queueItems, goal, goalBusy, todo, jobs, subagents } = input

  // 轮号不一定拿得到（有的宿主只给行的状态），此时用「最靠后那一行所在的轮」兜底 ——
  // 正在跑的那一轮永远在列表末尾。
  let activeTurn = runningTurn
  if (activeTurn === undefined && running) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const turn = messages[index]?.turn
      if (turn !== undefined) { activeTurn = turn; break }
    }
  }

  const turnStep = activeTurn === undefined ? undefined : readStep(rawRows, activeTurn)

  let lastActivityAt: number | undefined
  for (let index = Math.max(0, messages.length - 8); index < messages.length; index += 1) {
    const time = messages[index]?.time
    if (typeof time === 'number' && (lastActivityAt === undefined || time > lastActivityAt)) lastActivityAt = time
  }

  return {
    running,
    turnStep,
    lastActivityAt,
    queueItems,
    goal,
    goalBusy,
    todo,
    jobs,
    subagents,
    turnNo: runningTurn,
  }
}

/**
 * 把一帧喂给状态机，并扫掉过期租约。顺序即语义，不要重排。
 *
 * @param state - 上一帧的状态机
 * @param frame - 见 {@link StatusFrame}
 * @param now - 现在（毫秒）
 * @returns 新状态机（不修改入参）
 */
export function feedStatusFrame(state: SessionStatus, frame: StatusFrame, now: number): SessionStatus {
  const events: StatusEvent[] = [
    // 帧来源优先级最高：它是"现在在跑没跑"的权威。
    {
      type: 'turn',
      at: now,
      source: 'frame',
      running: frame.running,
      ...(frame.turnNo === undefined ? {} : { turnNo: frame.turnNo }),
      ...(frame.turnStep === undefined ? {} : { step: frame.turnStep }),
      ...(frame.lastActivityAt === undefined ? {} : { lastActivityAt: frame.lastActivityAt }),
    },
    { type: 'queue', at: now, source: 'snapshot', items: frame.queueItems },
    { type: 'goal', at: now, source: 'snapshot', goal: frame.goal, busy: frame.goalBusy },
    { type: 'plan', at: now, source: 'snapshot', todo: frame.todo },
    { type: 'jobs', at: now, source: 'snapshot', jobs: frame.jobs, subagents: frame.subagents },
  ]
  let next = state
  for (const event of events) next = sessionStatusReducer(next, event)
  return sweepExpired(next, now)
}
