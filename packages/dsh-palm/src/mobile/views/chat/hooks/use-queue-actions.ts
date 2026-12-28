/**
 * **排队消息的四个动作**（W3：从 `ChatView.tsx` 组件体内抽出的第二个 hook）。
 *
 * 编辑、删除、撤回、插队。四个动作看着简单，真正的难点都在**失败之后**：
 *
 * - 宿主说 `queue-item-not-found` —— 手机手里是旧快照，那条在宿主队列里早没了。
 *   卡片必须摘掉，否则屏幕上会留一张"删不掉的幽灵"。
 * - 网络失败 —— 请求根本没到宿主，队列里可能还留着。界面什么都不该动，
 *   而且错误码要说出来（隧道超时 vs 宿主拒绝，混成一句"没送到"下次还得靠猜）。
 * - 底稿（queued echo）必须跟着动作走：编辑换成新文本、删除/插话一并清掉，
 *   否则被删掉的消息会在 20 秒后"自己回到输入框"。
 *
 * C1b（2026-11-11）：所有动作的结果都**以应答里的权威队列为准**（`applyQueueAck`），
 * 不再维护隐藏表、也不再判断 `local-` 乐观项 —— 两者都已删除。
 *
 * @module dsh-palm/mobile/views/chat/use-queue-actions
 */
import { useCallback, useEffect, useRef } from 'react'

import { resumeQueue, updateQueue } from '../../../data/session.ts'
import {
  applyQueueAck,
  canResumeQueue,
  applyQueueMutation,
  restoreInsert,
} from '../../../stream/session-store.ts'
import { RpcCallError } from '../../../platform/rpc.ts'
import { forgetQueuedEcho, rememberQueuedEcho } from '../../../session/queued-echo.ts'
export interface QueueItemBase {
  id: string
  text: string
  requestId?: string
  editable?: boolean
  keepParts?: unknown[]
  receipts?: string[]
}

/** hook 的外部依赖（都是 ChatView 里的状态与回调）。 */
export interface QueueActionDeps<Item extends QueueItemBase = QueueItemBase> {
  sessionId: string
  /** 只读的当前队列（W3-6 起由 `useSessionQueue` 投影出来，本 hook 不再写它）。 */
  queueItems: readonly Item[]
  /** 立刻向宿主问一次排队快照（老宿主没有权威应答时的兜底）。 */
  refreshInbox: (options?: { fresh?: boolean }) => void
  setInput: (update: (previous: string) => string) => void
  toast: (message: string) => void
  applyTurnVerdict: (verdict: { running: boolean; force?: boolean }) => void
}

/**
 * 四个队列动作。
 *
 * 每个动作成功后都用 `applyQueueAck` 把应答里的权威队列落仓；只有老宿主没带队列时
 * 才退回 `refreshInbox`（多一次轮询，但不会猜错）。
 */
export function useQueueActions<Item extends QueueItemBase>(
  deps: QueueActionDeps<Item>,
): {
  handleQueueResume: (headId: string) => Promise<void>
  handleQueueEdit: (itemId: string, text: string) => Promise<void>
  handleQueueRemove: (itemId: string) => Promise<void>
  handleQueueWithdraw: (itemId: string) => Promise<void>
  handleQueueSteer: (itemId: string) => Promise<void>
} {
  const { sessionId, queueItems, refreshInbox, setInput, toast, applyTurnVerdict } = deps
  const visit = useRef<symbol>()
  useEffect(() => {
    visit.current = Symbol(sessionId)
    return () => { visit.current = undefined }
  }, [sessionId])

  const handleQueueResume = useCallback(async (headId: string): Promise<void> => {
    const owner = visit.current
    if (!owner || !canResumeQueue(sessionId, headId)) return
    try {
      const ack = await resumeQueue(sessionId, headId)
      if (owner !== visit.current) return
      applyQueueAck(sessionId, ack)
      toast('宿主已受理，正在核对队列')
    } catch {
      if (owner === visit.current) toast('无法确认队列是否继续执行，正在刷新')
    } finally {
      if (owner === visit.current) refreshInbox({ fresh: true })
    }
  }, [sessionId, refreshInbox, toast])

  const handleQueueEdit = useCallback(async (itemId: string, text: string): Promise<void> => {
    const owner = visit.current
    if (!owner) return
    const item = queueItems.find(entry => entry.id === itemId)
    if (!item || item.editable === false || item.keepParts?.length || item.receipts?.length || !text.trim()) return
    try {
      const ack = await updateQueue(sessionId, itemId, { kind: 'edit', content: [{ type: 'text', text }] })
      if (owner !== visit.current) return
      // Merge by item identity to retain the original request and event floor on older hosts.
      rememberQueuedEcho({ sessionId, text, at: Date.now(), itemId, ...(item.requestId ? { requestId: item.requestId } : {}) })
      // 方案 A：应答里的权威队列就是定论；老宿主没带才退回轮询。
      if (applyQueueAck(sessionId, ack)) return
      // 老宿主没带队列：这次写宿主已经收下，按动作收敛那一条（不是猜）。
      applyQueueMutation(sessionId, itemId, 'edit', text)
      refreshInbox({ fresh: true })
    } catch (reason: unknown) {
      if (owner !== visit.current) return
      refreshInbox({ fresh: true })
      const code = reason instanceof RpcCallError ? reason.error.code : undefined
      if (code === 'queue-item-not-found') {
        toast('这条已经不在队列里了，已从列表移除')
        return
      }
      toast('编辑没送到宿主，检查一下网络再试')
    }
  }, [sessionId, refreshInbox, queueItems, toast])

  const remove = useCallback(async (itemId: string): Promise<boolean> => {
    const owner = visit.current
    if (!owner) return false
    const item = queueItems.find(entry => entry.id === itemId)
    try {
      const ack = await updateQueue(sessionId, itemId, { kind: 'remove' })
      // 离开后保留底稿供原会话核对。旧应答也不能复活已撤销设备的数据。
      if (owner !== visit.current) return false
      if (item) forgetQueuedEcho(sessionId, item.text, item)
      if (!applyQueueAck(sessionId, ack)) {
        applyQueueMutation(sessionId, itemId, 'remove')
        refreshInbox({ fresh: true })
      }
      return true
    } catch (reason: unknown) {
      if (owner !== visit.current) return false
      const code = reason instanceof RpcCallError ? reason.error.code : undefined
      refreshInbox({ fresh: true })
      if (code === 'queue-item-not-found') {
        toast('这条已经不在队列里了，已从列表移除')
        return false
      }
      // 真失败：插入条的乐观撤回落在这里回滚：宿主还留着它，下一次快照应该重新出现。
      restoreInsert(sessionId, itemId)
      toast(`删除没成功（${code ?? 'network'}），请再试一次`)
      return false
    }
  }, [sessionId, refreshInbox, queueItems, toast])

  const handleQueueRemove = useCallback(async (id: string) => { await remove(id) }, [remove])

  const handleQueueWithdraw = useCallback(async (id: string): Promise<void> => {
    const owner = visit.current
    const item = queueItems.find(entry => entry.id === id)
    // Removal retires upload receipts. A text draft cannot restore those attachments.
    if (!item?.text || item.editable === false || item.keepParts?.length || item.receipts?.length) {
      toast('仅纯文本可撤回，附件消息仍在排队')
      return
    }
    if (!owner || !(await remove(id)) || owner !== visit.current) return
    setInput(previous => previous.trim() === '' ? item.text : previous + '\n' + item.text)
    toast('已放回输入框')
  }, [queueItems, remove, setInput, toast])

  /** 插队：把排队消息塞进当前回合（只有运行中才有意义）。 */
  const handleQueueSteer = useCallback(async (itemId: string): Promise<void> => {
    const owner = visit.current
    if (!owner) return
    const item = queueItems.find(entry => entry.id === itemId)
    try {
      const ack = await updateQueue(sessionId, itemId, { kind: 'steer' })
      if (owner !== visit.current) return
      if (item) forgetQueuedEcho(sessionId, item.text, item)
      // 插队后队列变成什么样，以应答里的权威队列为准。
      if (!applyQueueAck(sessionId, ack)) {
        // 老宿主没带队列：这次写宿主已经收下，按动作收敛那一条（不是猜）。
        applyQueueMutation(sessionId, itemId, 'steer')
        refreshInbox({ fresh: true })
      }
      toast('已插入当前回合')
    } catch (reason: unknown) {
      if (owner !== visit.current) return
      const code = reason instanceof RpcCallError ? reason.error.code : undefined
      if (code === 'steer-unavailable') {
        // 宿主说这一轮不再接受插话——它结束了，但 turn/end 帧可能丢掉（信道降级）。
        // 把宿主的运行态镜像过来，界面别再对已结束的回合提供插话。
        toast('当前轮次已结束，无法插话')
        applyTurnVerdict({ running: false, force: true })
        return
      }
      if (code === 'queue-item-not-found') {
        refreshInbox({ fresh: true })
        toast('消息已开始发送，无法插话')
        return
      }
      toast('插话失败')
    }
  }, [sessionId, refreshInbox, queueItems, toast, applyTurnVerdict])

  return { handleQueueResume, handleQueueEdit, handleQueueRemove, handleQueueWithdraw, handleQueueSteer }
}
