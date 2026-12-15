/**
 * 宿主时钟的 React 接线（把 `host-clock.ts` 的纯逻辑挂到 ChatView 上）。
 *
 * 单独成文件是为了不让 ChatView 再长——那里有"只许变短"的行数预算
 * （architecture.test.ts），而时钟接线本身没有视图逻辑。
 *
 * @module dsh-palm/mobile/views/chat/use-host-clock
 */
import { useMemo, useRef } from 'react'
import { createHostClock, type HostClock } from '../../../host-clock.ts'

export interface HostClockHandle {
  /** 用一帧的宿主时间戳校准（每帧一次，turn/start 帧除外）。 */
  sync: (hostMs: number) => void
  /**
   * 渲染时取一次**宿主时间**（毫秒）。
   *
   * 以前这里返回的是「宿主时间 − 本机墙钟」的偏移，行内再算
   * `Date.now() + 偏移 − 锚点` —— 两次读墙钟之间手机校时就会把误差带回来。
   * 现在直接把宿主时间交给渲染层做减法（W3-5）。
   *
   * **没校准过时返回 undefined（不猜）**：锚点是宿主时间域，拿手机墙钟来减就是
   * 把「手机−宿主」的校时差直接叠到读数上（真机“有时偏几秒”的根因）。调用方在
   * undefined 时不显示秒表数字，等页面响应里的 serverNow 校准（+RTT/2）或帧到来。
   * 读数完全由单调时钟推进，手机墙钟怎么跳都不参与。
   */
  hostNow: () => number | undefined
  /** 丢掉基准（测试/重置用）；正常换会话**不**调用——宿主时钟是设备级的。 */
  reset: () => void
}

export function useHostClock(): HostClockHandle {
  const ref = useRef<HostClock | undefined>(undefined)
  return useMemo<HostClockHandle>(() => {
    const clock = (): HostClock => {
      if (ref.current === undefined) ref.current = createHostClock()
      return ref.current
    }
    return {
      sync: (hostMs: number) => { clock().sync(hostMs) },
      hostNow: () => clock().now(),
      reset: () => { ref.current = undefined },
    }
  }, [])
}
