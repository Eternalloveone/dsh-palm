/** One queue panel for the next turn and inserts into this one. */
export interface QueueCardItem {
  id: string
  placement: 'queued' | 'steering' | 'context'
  text: string
  editable: boolean
}
import { QueueDock } from '../../../components/queue-dock.tsx'
import { withdrawInsert } from '../../../stream/session-store.ts'
import { InsertBarView, useInsertEntries } from './insert-bar.tsx'

export interface QueueCardProps {
  sessionId: string
  items: QueueCardItem[]
  running: boolean
  blocked?: string | undefined
  onResume?(headId: string): Promise<void>
  onEdit(itemId: string, text: string): Promise<void>
  onRemove(itemId: string): Promise<void>
  onSteer(itemId: string): Promise<void>
  onWithdraw(itemId: string): Promise<void>
}

export function QueueCard({ sessionId, items, running, blocked, onResume, onEdit, onRemove, onSteer, onWithdraw }: QueueCardProps) {
  const entries = useInsertEntries(sessionId)
  const queued = items.filter(item => item.placement === 'queued')
  if (queued.length === 0 && entries.length === 0) return null
  return (
    <div className="queue-dock" data-queue-dock="">
      {queued.length > 0 && (
        <QueueDock
          items={queued}
          running={running && !blocked} blocked={blocked}
          onResume={onResume}
          onEdit={onEdit}
          onRemove={onRemove}
          onSteer={onSteer}
          onWithdraw={onWithdraw}
        />
      )}
      <InsertBarView
        entries={entries}
        running={running}
        onWithdraw={(id) => {
          // 先落撤回回执：宿主 RPC 慢时界面也不该继续挂着这条；失败由
          // `handleQueueRemove` 调 restoreInsert 放回来。
          withdrawInsert(sessionId, id)
          onWithdraw(id)
        }}
        onRemove={onRemove}
      />
    </div>
  )
}
