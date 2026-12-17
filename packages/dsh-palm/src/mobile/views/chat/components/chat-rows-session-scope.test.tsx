// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { ChatRows, type ChatRowsView } from './chat-rows.tsx'
import { messageKey } from '../lib/chat-layout.ts'
import type { RenderMessage } from '../../../render/messages.ts'

const makeRow = (id: string, text: string): RenderMessage => ({
  id,
  kind: 'assistant',
  text,
  turn: 1,
  step: 1,
  seq: 1,
  time: 1_700_000_000_000,
  tools: [{ callId: 'call-1', name: 'bash', state: 'ok' }],
  flow: [{ kind: 'tool', callId: 'call-1' }, { kind: 'text', text }],
})

const viewOf = (sessionId: string, message: RenderMessage): ChatRowsView => ({
  messages: [message],
  sessionId,
  showToolCalls: true,
  showSystemMessages: false,
  clockAnchor: undefined,
  liveTurn: undefined,
  settledOf: () => true,
  isRowRunning: () => false,
  running: false,
  activeTurn: 1,
  newestCardTurn: undefined,
  hasClosedTurn: () => true,
  rowOfInterrupted: row => row,
  rowKeyOf: messageKey,
  estimateHeight: () => 80,
  focusMsgId: undefined,
  chatHitQuery: '',
  effectiveFocusQuery: undefined,
  regenerateFor: () => undefined,
  stickyProcRow: undefined,
  hasOlder: false,
  loading: false,
  loadOlder: () => undefined,
  onOpenFile: () => undefined,
})

describe('消息行状态按会话隔离', () => {
  it('切换到轮步号相同的会话时，不继承上一场过程卡的展开状态', () => {
    const sessionA = makeRow('assistant-A', '旧会话输出')
    const sessionB = makeRow('assistant-B', '新会话输出')
    const rendered = render(<ChatRows {...viewOf('session-A', sessionA)} />)
    const headA = rendered.container.querySelector('.chat-proc-head')!
    fireEvent.click(headA)
    expect(headA.getAttribute('aria-expanded')).toBe('true')

    rendered.rerender(<ChatRows {...viewOf('session-B', sessionB)} />)
    expect(rendered.container.querySelector('.chat-proc-head')?.getAttribute('aria-expanded')).toBe('false')
    expect(rendered.container.querySelector('[data-row-key]')?.getAttribute('data-row-key')).toBe('t1.1')
  })
})
