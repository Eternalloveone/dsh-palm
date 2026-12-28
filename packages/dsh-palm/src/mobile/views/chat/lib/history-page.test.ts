// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { adoptOlderPage, prepareOlderPage } from './history-page.ts'
import type { EventFolder, RenderMessage } from '../../../render/messages.ts'
import type { ChatPageResult } from '../../../data/chat-page.ts'

function row(id: string, seq: number, extra: Partial<RenderMessage> = {}): RenderMessage {
  return { id, role: 'assistant', text: id, seq, ...extra } as RenderMessage
}

function page(rows: RenderMessage[]): ChatPageResult {
  return { rows, hasMore: true } as unknown as ChatPageResult
}

describe('prepareOlderPage', () => {
  it('renders the page and remembers the raw host rows', async () => {
    const raw = [row('a', 1)]
    const remembered: Array<readonly RenderMessage[]> = []
    const rows = await prepareOlderPage(page(raw), {
      sessionId: 's-1',
      rememberRawPage: value => remembered.push(value),
      cardRecovery: { confirmed: new Set<number>() },
      loadCards: vi.fn(async () => []),
      rememberCards: vi.fn(),
    })
    expect(remembered[0]).toBe(raw)
    expect(rows.length).toBeGreaterThan(0)
  })

  it('只确认实际读到的轮次，取消后不记忆任何页面和卡片', async () => {
    for (const cancelled of [false, true]) {
      const controller = new AbortController()
      const confirmed = new Set<number>()
      const rememberCards = vi.fn()
      const rememberRawPage = vi.fn()
      const raw = [1, 2].map(turn => row('a' + turn, turn, {
        kind: 'assistant', turn, tools: [{ state: 'ok', name: 'read', callId: 't' + turn }],
      } as Partial<RenderMessage>))
      await prepareOlderPage(page(raw), {
        sessionId: 's', rememberRawPage, rememberCards, signal: controller.signal, cardRecovery: { confirmed },
        loadCards: async () => {
          if (cancelled) controller.abort()
          return [row('turn-tail:1', 4, { kind: 'turn', turn: 1 })]
        },
      })
      expect([...confirmed]).toEqual(cancelled ? [] : [1])
      expect(rememberCards).toHaveBeenCalledTimes(cancelled ? 0 : 1)
      expect(rememberRawPage).toHaveBeenCalledTimes(cancelled ? 0 : 1)
    }
  })

  it('merges cards that were read for a missing turn', async () => {
    const rows = await prepareOlderPage(page([row('a', 1)]), {
      sessionId: 's-1',
      rememberRawPage: () => {},
      cardRecovery: { confirmed: new Set<number>() },
      loadCards: vi.fn(async () => [row('card', 2, { kind: 'turn', turn: 1 } as Partial<RenderMessage>)]),
      rememberCards: vi.fn(),
    })
    expect(rows.length).toBeGreaterThan(0)
  })
})

describe('adoptOlderPage', () => {
  it('prepends into the fold and adopts its snapshot', () => {
    const folder = {
      snapshot: () => [row('x', 9)],
      seed: vi.fn(),
      prepend: vi.fn(),
    } as unknown as EventFolder
    const applied: RenderMessage[][] = []
    adoptOlderPage([row('a', 1)], { first: row('x', 9) }, {
      folder,
      commitRows: vi.fn(),
      applyRows: rows => applied.push(rows),
    })
    expect(folder.prepend).toHaveBeenCalled()
    expect(applied).toHaveLength(1)
  })

  it('preserves both sides of disjoint history when filling a gap', () => {
    const folder = {
      snapshot: () => [row('first', 1), row('tail', 10)], lastSeq: 10,
      seed: vi.fn(), prepend: vi.fn(),
    } as unknown as EventFolder
    adoptOlderPage([row('middle', 6)], { first: row('first', 1), maxRows: 80, beforeSeq: 10 }, {
      folder, commitRows: vi.fn(), applyRows: vi.fn(),
    })
    expect(folder.seed).toHaveBeenCalledWith([row('first', 1), row('middle', 6), row('tail', 10)], 10)
  })

  it('reseeds the window for a disjoint locate page', () => {
    const folder = {
      snapshot: () => [row('z', 50), row('y', 2)],
      lastSeq: 55,
      seed: vi.fn(),
      prepend: vi.fn(),
    } as unknown as EventFolder
    adoptOlderPage([row('a', 30)], { first: row('x', 1), maxRows: 40 }, {
      folder,
      commitRows: vi.fn(),
      applyRows: vi.fn(),
    })
    expect(folder.seed).toHaveBeenCalledWith([expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'z' })], 55)
    expect(folder.prepend).not.toHaveBeenCalled()
  })

  it('commits through the row model when the fold does not exist yet', () => {
    const commitRows = vi.fn()
    adoptOlderPage([row('a', 1)], { first: row('x', 9) }, {
      folder: undefined,
      commitRows,
      applyRows: vi.fn(),
    })
    expect(commitRows).toHaveBeenCalledTimes(1)
  })
})
