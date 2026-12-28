/**
 * 消息长按菜单 + 「编辑并重新发送」面板。
 *
 * S6c 从 `ChatView` 搬出：菜单只是把「用户长按了哪一行、点了哪一项」翻译成回调，
 * 真正做事的人（复制 / 分享 / 引用 / 建选区 / 重发）都还在会话层。
 *
 * 几个真机细节原样保留，别"优化"掉：
 * - 长按抬手补发的 click 可能落在背板或菜单项上，两处都要拦截；
 * - 「选择文字」要先关菜单再建选区，否则系统的手柄一起被关掉；
 * - 过程行（`row` 存在）与普通气泡（`row` 不存在）的菜单项不同，不能合并。
 */
import { useRef, useState, type MouseEvent, type MutableRefObject } from 'react'
import type { MessageCtxMenuState } from '../../../ctx-menu.ts'
import { Overlay } from '../../../ui/overlay.tsx'
import { newRequestId } from '../../../data/session.ts'
import { Button } from '../../../ui/primitives.tsx'

export type { MessageCtxMenuState } from '../../../ctx-menu.ts'

export interface MessageMenuProps {
  menu: MessageCtxMenuState | undefined
  /** 菜单打开的时刻，区分连续打开的菜单。 */
  openedAtRef: MutableRefObject<number>
  onClose: () => void
  /** 复制一段文字并弹一句回执。 */
  onCopy: (text: string, message?: string) => void
  onShare: (text: string) => void
  onQuote: (text: string) => void
  /** 在被长按的元素上建选区（返回是否成功）。 */
  onSelectText: (target: Element | undefined) => boolean
  /** 用户点了「编辑并重新发送」。 */
  onEdit: (edit: { messageId: string; text: string }) => void
  /** 正在编辑的消息（undefined 时面板不渲染）。 */
  edit: { messageId: string; text: string } | undefined
  onCancelEdit: () => void
  onConfirmEdit: (value: string, requestId: string) => Promise<void>
}

export function MessageMenu(props: MessageMenuProps) {
  const { menu, openedAtRef, onClose, onCopy, onShare, onQuote, onSelectText, onEdit, edit, onCancelEdit, onConfirmEdit } = props
  // 长按从消息行开始，抬手生成的 click 可能直接命中覆盖手指的「复制」等按钮。
  // 只接受本次菜单打开后开始的手势。键盘与辅助技术触发的 click 没有按下事件。
  const pressedAt = useRef<number | undefined>(undefined)
  const gesture = {
    onPointerDownCapture: () => { pressedAt.current = openedAtRef.current },
    onPointerCancelCapture: () => { pressedAt.current = undefined },
    onClickCapture: (event: MouseEvent) => {
      const startedHere = pressedAt.current === openedAtRef.current
      pressedAt.current = undefined
      if (startedHere || event.detail === 0) return
      event.preventDefault()
      event.stopPropagation()
    },
  }
  return (
    <>
      {menu !== undefined && (
        <>
          <div
            className="ctx-backdrop"
            {...gesture}
            onClick={onClose}
            onContextMenu={(event) => { event.preventDefault(); onClose() }}
          />
          <div
            className="ctx-menu"
            {...gesture}
            role="menu"
            aria-label="消息操作"
            style={{ left: menu.x, top: menu.y }}
          >
            {menu.row !== undefined && (
              <div className="ctx-head" role="presentation">
                <span className="ctx-head-text">
                  {menu.row.title}
                  {menu.row.summary === '' ? '' : ' · ' + menu.row.summary}
                </span>
                {menu.row.state !== '' && <span className="ctx-head-state">{menu.row.state}</span>}
              </div>
            )}
            {menu.row !== undefined && (
              <Button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={() => {
                  const { row } = menu
                  onClose()
                  if (row !== undefined) { onCopy((row.title + (row.summary === '' ? '' : ' · ' + row.summary)).trim(), '已复制这一行') }
                }}
              >
                复制这一行
              </Button>
            )}
            {menu.row?.command !== undefined && menu.row.command !== '' && (
              <Button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={() => {
                  const { row } = menu
                  onClose()
                  if (row?.command !== undefined) onCopy(row.command, '已复制命令')
                }}
              >
                复制命令
              </Button>
            )}
            {menu.kind === 'user' && menu.messageId !== undefined && (
              <Button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={() => {
                  const { text, messageId } = menu
                  onClose()
                  if (messageId !== undefined) onEdit({ messageId, text })
                }}
              >
                编辑并重新发送
              </Button>
            )}
            {menu.raw !== undefined && menu.row === undefined && (
              <Button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={() => { const { raw } = menu; onClose(); onCopy(raw ?? '', '已复制原文') }}
              >
                复制原文
              </Button>
            )}
            <Button
              type="button"
              role="menuitem"
              className="ctx-item"
              onClick={() => { const { text } = menu; onClose(); onCopy(text) }}
            >
              {menu.row === undefined ? '复制' : '复制整条回复'}
            </Button>
            <Button
              type="button"
              role="menuitem"
              className="ctx-item"
              onClick={() => { const { text } = menu; onClose(); onQuote(text) }}
            >
              引用
            </Button>
            {menu.row === undefined && (
              <Button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={() => { const { raw, text } = menu; onClose(); onShare(raw ?? text) }}
              >
                分享
              </Button>
            )}
            {(() => {
              const canSelect = menu.target !== undefined
              if (!canSelect) return null
              return (
                <Button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  onClick={() => {
                    const { target } = menu
                    onClose()
                    // 建好选区后浏览器会抬起手柄，系统"复制"菜单随之可用。
                    onSelectText(target)
                  }}
                >
                  选择文字
                </Button>
              )
            })()}
            <Button
              type="button"
              role="menuitem"
              className="ctx-item ctx-item-cancel"
              onClick={() => { onClose() }}
            >
              取消
            </Button>
          </div>
        </>
      )}
      {edit !== undefined && (
        <RevisionEditor key={edit.messageId} initial={edit.text} cancel={onCancelEdit} send={onConfirmEdit} />
      )}
    </>
  )
}

/** Preserve the exact text and one idempotency key until this revision is accepted. */
function RevisionEditor({ initial, cancel, send }: {
  initial: string
  cancel: () => void
  send: MessageMenuProps['onConfirmEdit']
}) {
  const [text, setText] = useState(initial)
  const [busy, setBusy] = useState(false)
  const attempt = useRef<{ text: string; id: string; pending: boolean } | undefined>(undefined)
  const close = () => { if (!attempt.current?.pending) cancel() }
  const submit = async () => {
    if (!text.trim() || attempt.current?.pending) return
    const id = attempt.current?.text === text ? attempt.current.id : newRequestId()
    attempt.current = { text, id, pending: true }
    setBusy(true)
    try { await send(text, id) } finally {
      attempt.current.pending = false
      setBusy(false)
    }
  }
  return (
    <Overlay title="编辑并重新发送" onClose={close} scrimClassName="dialog-backdrop" panelClassName="dialog">
      <h2 className="dialog-title">编辑并重新发送</h2>
      <textarea className="dialog-input" aria-label="编辑并重新发送" rows={6} value={text} readOnly={busy}
        onChange={event => { setText(event.target.value) }} />
      <div className="dialog-actions">
        <Button className="dialog-btn" disabled={busy} onClick={close}>取消</Button>
        <Button className="dialog-btn dialog-btn-primary" disabled={busy || !text.trim()} onClick={() => { void submit() }}>
          {busy ? '发送中…' : '发送'}
        </Button>
      </div>
    </Overlay>
  )
}
