/** Connection status and per-session delivery review. */
import { useEffect, useState } from 'react'
import { Button } from '../../../ui/primitives.tsx'
import { ConfirmDialog } from '../../../components/dialog.tsx'

export function OutboxReview({ text, busy, resolve }: {
  text: string
  busy: boolean
  resolve: (action: 'check' | 'retry' | 'discard') => Promise<void>
}) {
  const [confirm, setConfirm] = useState<'retry' | 'discard'>()
  return (
    <div className="chat-offline-banner" data-state="review" role="group" aria-label="核实离线消息">
      <details>
        <summary>离线消息待核实 · 后续补发已暂停</summary>
        <p>{text}</p>
      </details>
      <Button disabled={busy} onClick={() => void resolve('check')}>核实送达</Button>
      <Button disabled={busy} onClick={() => setConfirm('retry')}>重试</Button>
      <Button disabled={busy} onClick={() => setConfirm('discard')}>移除</Button>
      {confirm && (
        <ConfirmDialog
          title={confirm === 'retry' ? '重试这条消息？' : '移除本地待发记录？'}
          body={confirm === 'retry' ? '请先核对聊天记录。旧版宿主可能重复处理同一条消息。' : '这不会撤回宿主已接收的消息。'}
          confirmLabel={confirm === 'retry' ? '确认重试' : '确认移除'}
          onConfirm={() => { setConfirm(undefined); void resolve(confirm) }}
          onCancel={() => setConfirm(undefined)}
        />
      )}
    </div>
  )
}


/** 「已重连」停留多久再淡出：够看清一句话，又不占着版面。 */
export const RECONNECT_FLASH_MS = 800

/** gone = 已收起（0 高）；off = 断着；back = 刚恢复。 */
type OfflineState = 'gone' | 'off' | 'back'

export interface OfflineBannerProps {
  /** 是否连不上宿主（真相源：真实请求的连通性总线，不是 navigator.onLine）。 */
  offline: boolean
}

export function OfflineBanner({ offline }: OfflineBannerProps) {
  // 进页面就断着时首帧直接是断线态，不先画一帧空行。
  const [state, setState] = useState<OfflineState>(offline ? 'off' : 'gone')

  useEffect(() => {
    if (offline) { setState('off'); return }
    setState(prev => (prev === 'off' ? 'back' : prev))
  }, [offline])

  useEffect(() => {
    if (state !== 'back') return
    const timer = setTimeout(() => { setState('gone') }, RECONNECT_FLASH_MS)
    return () => { clearTimeout(timer) }
  }, [state])

  return (
    <div className="chat-offline-banner" data-state={state} role="status">
      {state === 'off' ? '网络慢了一点，正在恢复…' : state === 'back' ? '已重连' : ''}
    </div>
  )
}

export function OtherReviews({ count, open }: { count: number; open: () => void }) {
  return <div className="chat-offline-banner" data-state="review">
    <Button type="button" onClick={open}>{count} 个其他会话有消息待核实 · 查看任务 ›</Button>
  </div>
}
