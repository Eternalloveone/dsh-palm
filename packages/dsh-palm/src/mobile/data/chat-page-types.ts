import type { HistoryCut, SessionProjectionsBlock } from '../../api-proxy-types.ts'
import type { ChatOpenExtras } from '../api.ts'
import type { RenderMessage, TodoSnapshot } from '../render/messages.ts'

/** One folded chat page as the surface consumes it (any source). */
export interface ChatPageResult extends HistoryCut {
  rows: RenderMessage[]
  /** Event-seq watermark (replay floor for restoring the live folder). */
  maxSeq: number
  hasMore: boolean
  todo?: TodoSnapshot
  projections?: SessionProjectionsBlock
  /** The running turn's logged `turn/start` time (epoch ms), when the tail
   *  window holds an open turn boundary — the turn-clock anchor (desktop
   *  parity). Only the tail page may carry it (an older page's boundary is
   *  not the open one). */
  turnStartAt?: number
  /** 同一次读取顺带回来的小目录（A）：只有请求了 include 的尾部读才会有。 */
  extras?: ChatOpenExtras
  /**
   * 首屏快照一起带回的目标投影（与行同一个切面）。
   *
   * 有它就不用再单独问 `mobile.goal` —— 目标条与正文同一帧到位，
   * 不会出现"正文已经在、目标条晚一步"的中间态。`null` 也是有效值（确认没有目标）。
   */
  goal?: unknown
  /** 目标的授权相位（armed / disarmed），与 goal 一起回来才有意义。 */
  goalActivation?: 'armed' | 'disarmed'
  /** 这份是原子快照（mobile.sessionState）给的，不是 logTail 单独取的。 */
  entrySnapshot?: boolean
  /** 日志里最后一条事件的宿主时间（尾页直读才有）。判「这一轮是不是被打断」要多一条
   *  静默证据：名单说不跑 + 日志彻底静默，才算死掉；只有名单说不跑可能只是名单滞后。 */
  lastEventAt?: number
  /** 宿主构建响应时的墙上时间；若来自网络，已用 RTT/2 补到“本地收到这一刻”的估计。 */
  serverNow?: number
}
