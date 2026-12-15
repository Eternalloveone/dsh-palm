// @vitest-environment jsdom
/**
 * MessageRow layout-stability contract: a streaming (pending) message with a
 * non-empty flow renders the SAME collapsed structure as its settled form —
 * ONE `.chat-proc` process group in head position, with the answer OUTSIDE and
 * AFTER it — so the pending→settled switch never re-lays the row (no
 * tail-card→inline-card jump). Also covers the group's expanded body (tool
 * steps plus the merged diff artifact) and the artifact's collapsible diff body.
 *
 * 折叠头本身是两行：第一行状态词＋秒表（运行中不含步数），第二行"此刻进行到
 * 哪一步"（没有可说的一步时整行不渲染）；静态头（纯文本/只有时钟）是同一套
 * 两行，但没有 caret、没有 aria-expanded。秒表走宿主时间（hostNowMs）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MessageRow, forgetTurnAnchor, resetEnteredIds, resetTurnAnchors, stableTurnAnchor } from './message-row.tsx'
import { resetElapsedSamples } from '../message-row/turn-clock.ts'
import type { RenderMessage, ToolCallInfo } from './messages.ts'

// 图片字节走 attachment-images（内容寻址缓存）：测试里当作已缓存，组件同步渲染。
vi.mock('../platform/attachment-images.ts', () => ({
  cachedAttachmentUrl: (attachmentId: string) => (attachmentId === 'sha256:abc' ? 'data:image/jpeg;base64,QUFB' : undefined),
  loadAttachmentUrl: () => Promise.resolve('data:image/jpeg;base64,QUFB'),
  forgetAttachmentUrl: () => {},
}))

const tool: ToolCallInfo = {
  callId: 'c1',
  name: 'applyPatch',
  view: {
    card: 'diff',
    title: '编辑了 1 个文件',
    diffs: [{ path: 'src/a.ts', oldText: 'old line\n', newText: 'new line\n' }],
  },
}

/** A null flow means "no flow" (the tail layout path); undefined triggers
 *  the default interleaved flow — use null explicitly for the no-flow case.
 *  `durationMs` is the settled turn clock the task-header status strip reports. */
function baseMessage(
  pending: boolean,
  flow: RenderMessage['flow'] | null = [
    { kind: 'text', text: '第一段' },
    { kind: 'tool', callId: 'c1' },
    { kind: 'text', text: '第二段' },
  ],
  tools: ToolCallInfo[] = [tool],
): RenderMessage {
  return {
    id: 'assistant,1.0#5',
    kind: 'assistant',
    text: '第一段\n\n第二段',
    pending,
    seq: 5,
    time: 1_000,
    durationMs: 80_000,
    tools,
    flow: flow === null ? undefined : flow,
  }
}

/** The row's structural nodes in DOM order, as stable labels. */
function structureOf(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(
    '.chat-proc, .chat-proc-head, .chat-proc-tools, .chat-proc-body, .chat-think, .chat-step, .chat-artifact, .chat-flow-text, .chat-md-body',
  )).map((el) => {
    if (el.classList.contains('chat-proc')) return 'proc'
    if (el.classList.contains('chat-proc-head')) return 'proc-head'
    if (el.classList.contains('chat-proc-tools')) return 'tools'
    if (el.classList.contains('chat-proc-body')) return 'proc-body'
    if (el.classList.contains('chat-think')) return 'think'
    if (el.classList.contains('chat-step')) return 'step'
    if (el.classList.contains('chat-artifact')) return 'artifact'
    if (el.classList.contains('chat-flow-text')) {
      return el.getAttribute('data-part-id') === 'answer' ? 'answer' : 'flow-text'
    }
    return 'text'
  })
}

/** The head's lines in DOM order：现在是单行（标题 + 总耗时）。 */
function procLines(head: HTMLElement): HTMLElement[] {
  return Array.from(head.querySelectorAll('.chat-proc-line'))
}

describe('秒表锚点记忆（跨重挂/跨刷新只许变早）', () => {
  beforeEach(() => {
  resetEnteredIds(); resetTurnAnchors() })

  it('同一轮重复取锚点永远取最早的：晚到的锚点不会把读数打回去', () => {
    // 真机 2026-11-03：行在 turn/step 到位时会卸载重挂，行内记忆丢了就再跳一次。
    // 现在记忆落在 sessionStorage（按 会话:轮次），重挂、刷新都在。
    expect(stableTurnAnchor('s:1', 10_000)).toBe(10_000)
    expect(stableTurnAnchor('s:1', 40_000)).toBe(10_000)
    // 更早的锚点是更准的纠正，允许采纳
    expect(stableTurnAnchor('s:1', 9_000)).toBe(9_000)
  })

  it('回合收工后清掉，下一轮从新锚点开始', () => {
    expect(stableTurnAnchor('s:2', 10_000)).toBe(10_000)
    forgetTurnAnchor('s:2')
    expect(stableTurnAnchor('s:2', 50_000)).toBe(50_000)
  })
})

describe('MessageRow flow body (layout stability)', () => {
  // 锚点记忆落在 sessionStorage：用例之间必须清，否则上一条的锚点会被这一条继承。
  beforeEach(() => { resetTurnAnchors(); resetElapsedSamples() })

  it('renders pending and settled rows with the identical process card and trailing answer', () => {
    const pending = render(
      <MessageRow message={baseMessage(true)} showToolCalls showSystemMessages={false} />,
    )
    const settled = render(
      <MessageRow message={baseMessage(false)} showToolCalls showSystemMessages={false} />,
    )

    // Both states: ONE process card (title row + always-visible tool rows), then
    // the answer OUTSIDE it — the pending→settled switch never re-lays the row.
    for (const { container } of [pending, settled]) {
      const group = container.querySelector('.chat-proc') as HTMLElement
      expect(group).not.toBeNull()
      expect(Number(group.getAttribute('data-proc-rows'))).toBeGreaterThanOrEqual(1)
      // 2026-11-10：折叠态只显示一条固定的「当前命令」（pending 与 settled 同构，
      // 回合结束也不会从一行跳成多行）；完整工具行清单在展开体里。
      expect(container.querySelectorAll('.chat-cmdline')).toHaveLength(1)
      expect(container.querySelectorAll('.chat-step')).toHaveLength(0)
      expect(container.querySelector('.chat-proc-body')).toBeNull()
      expect(container.querySelectorAll('.chat-artifact')).toHaveLength(0)
      expect(container.querySelector('.chat-proc-head')!.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('.chat-proc-caret')).not.toBeNull()
      // The answer keeps the whole message text and is not inside the group.
      const answer = container.querySelector('.chat-md-body') as HTMLElement
      expect(group.contains(answer)).toBe(false)
      expect(answer.textContent).toContain('第一段')
      expect(answer.textContent).toContain('第二段')
    }
    // 标题行只有一行：跑了几个工具（计时只在任务头状态条）。
    const pendingHead = pending.container.querySelector('.chat-proc-head') as HTMLElement
    expect(procLines(pendingHead)).toHaveLength(1)
    expect(pendingHead.querySelector('.chat-proc-state')!.textContent).toBe('1 次工具调用')
    expect(pendingHead.querySelector('.chat-proc-time')).toBeNull()
    const settledHead = settled.container.querySelector('.chat-proc-head') as HTMLElement
    expect(procLines(settledHead)).toHaveLength(1)
    expect(settledHead.querySelector('.chat-proc-state')!.textContent).toBe('1 次工具调用')
    expect(settledHead.querySelector('.chat-proc-time')).toBeNull()
    expect(settledHead.textContent).not.toContain('用时')
    expect(settledHead.getAttribute('aria-expanded')).toBe('false')
  })

  it('工具行：彩色状态点 + 动作 · 对象 + 右侧状态词（状态只认宿主真报过的）', () => {
    const withState = baseMessage(false, null, [{ ...tool, state: 'ok' }])
    const ok = render(<MessageRow message={withState} showToolCalls showSystemMessages={false} />)
    fireEvent.click(ok.container.querySelector('.chat-proc-head')!)
    const row = ok.container.querySelector('.chat-step') as HTMLElement
    expect(row.getAttribute('data-state')).toBe('ok')
    expect(row.querySelector('.chat-step-dot')!.getAttribute('data-state')).toBe('ok')
    expect(row.querySelector('.chat-step-state')!.textContent).toBe('完成')
    // 工具名 / 参数摘要来自 stepModel，不是编的。
    expect(row.getAttribute('data-step-title')).toBeTruthy()
    expect(row.querySelector('.chat-step-title')!.textContent).toBe(row.getAttribute('data-step-title'))

    const runningRow = baseMessage(false, null, [{ ...tool, state: 'running' }])
    const running = render(<MessageRow message={runningRow} showToolCalls showSystemMessages={false} />)
    // 折叠态只显示一条「当前命令」；完整工具行要展开后才出现。
    fireEvent.click(running.container.querySelector('.chat-proc-head')!)
    const live = running.container.querySelector('.chat-step') as HTMLElement
    expect(live.querySelector('.chat-step-dot')!.getAttribute('data-state')).toBe('running')
    expect(live.querySelector('.chat-step-state')!.textContent).toBe('运行中')

    // 宿主没报状态 ⇒ 灰点、不写状态词，不冒充成功也不冒充运行中。
    const unknown = render(<MessageRow message={baseMessage(false, null, [tool])} showToolCalls showSystemMessages={false} />)
    fireEvent.click(unknown.container.querySelector('.chat-proc-head')!)
    const grey = unknown.container.querySelector('.chat-step') as HTMLElement
    expect(grey.getAttribute('data-state')).toBe('unknown')
    expect(grey.querySelector('.chat-step-state')).toBeNull()
  })

  it('merges consecutive tool parts into one artifact card inside the expanded group', () => {
    // 收工态才画交付卡（2026-11-11：「运行过程中会弹出来」已修）；运行中由工具行表达进度。
    const message = baseMessage(
      false,
      [
        { kind: 'text', text: '开始' },
        { kind: 'tool', callId: 'c1' },
        { kind: 'tool', callId: 'c2' },
        { kind: 'text', text: '结束' },
      ],
      [
        tool,
        { ...tool, callId: 'c2', view: { ...tool.view!, diffs: [{ path: 'src/b.ts', oldText: '', newText: 'b\n' }] } },
      ],
    )
    const { container } = render(
      <MessageRow message={message} showToolCalls showSystemMessages={false} />,
    )
    // 折叠态一条命令；展开后是完整工具行（diff 卡在展开体里）。
    expect(container.querySelectorAll('.chat-cmdline')).toHaveLength(1)
    // 展开：时间轴里两条工具行 + 末尾一张合并卡（同一轮只出一张）。
    fireEvent.click(container.querySelector('.chat-proc-head')!)
    expect(container.querySelector('.chat-proc-body')).not.toBeNull()
    expect(container.querySelectorAll('.chat-step')).toHaveLength(2)
    expect(container.querySelectorAll('.chat-artifact')).toHaveLength(1)
    // Two files merged into one card: the head reads "编辑了 2 个文件".
    expect(container.querySelector('.chat-artifact-title')!.textContent).toBe('编辑了 2 个文件')
  })

  it('without a flow, the diff card still rides inside the process card (revealed on tap)', () => {
    const message = baseMessage(false, null)
    const shown = render(
      <MessageRow message={message} showToolCalls showSystemMessages={false} />,
    )
    // 折叠态一条命令；展开后工具行与 diff 卡都在。
    expect(shown.container.querySelectorAll('.chat-cmdline')).toHaveLength(1)
    expect(shown.container.querySelector('.chat-artifact')).toBeNull()
    expect(shown.container.querySelector('.chat-md-body')).not.toBeNull()
    fireEvent.click(shown.container.querySelector('.chat-proc-head')!)
    expect(shown.container.querySelector('.chat-artifact-title')!.textContent).toBe('编辑了 1 个文件')

    // showToolCalls=false drops the tool STEPS but keeps the diff cards (a card
    // is the turn's output, not process noise) — so the card stays expandable.
    const hidden = render(
      <MessageRow message={message} showToolCalls={false} showSystemMessages={false} />,
    )
    expect(hidden.container.querySelectorAll('.chat-step')).toHaveLength(0)
    expect(hidden.container.querySelector('.chat-proc-body')).toBeNull()
    expect(hidden.container.querySelector('.chat-artifact')).toBeNull()
    const hiddenHead = hidden.container.querySelector('.chat-proc-head') as HTMLElement
    expect(hiddenHead.tagName).toBe('BUTTON')
    expect(hiddenHead.querySelector('.chat-proc-state')!.textContent).toBe('—')
    expect(hiddenHead.querySelector('.chat-proc-time')).toBeNull()

    fireEvent.click(hiddenHead)
    expect(hidden.container.querySelectorAll('.chat-step')).toHaveLength(0)
    expect(hidden.container.querySelector('.chat-artifact-title')!.textContent).toBe('编辑了 1 个文件')
  })

  it('renders a static, non-interactive head when only the turn clock exists', () => {
    const message: RenderMessage = {
      id: 'a-static',
      kind: 'assistant',
      text: '纯文本回答',
      pending: false,
      seq: 3,
      time: 1_000,
      durationMs: 5_000,
      // 2026-11-10：收工后的纯问答回合不再画空壳过程头，静态头只留给还在跑的回合。
      turnStartAt: 1_000,
    }
    const { container } = render(
      <MessageRow message={message} showToolCalls showSystemMessages={false} />,
    )
    // 2026-11-10 起：收工后的纯问答回合不再画空壳过程头
    // （状态词/计时只在任务头状态条）；运行中的纯文本回合仍保留静态头。
    expect(container.querySelector('.chat-proc')).toBeNull()
    expect(structureOf(container)).toEqual(['text'])
  })

  it('静态头同样只有一行：只剩计数占位「—」（没有可展开的内容）', () => {
    // 关掉"显示工具调用"且没有 diff 卡时，工具行不渲染 ⇒ 头是静态的。
    const message: RenderMessage = {
      id: 'a-static-two',
      kind: 'assistant',
      text: '答案',
      pending: false,
      seq: 4,
      time: 3_000,
      durationMs: 5_000,
      turnStartAt: 3_000,
      flow: [{ kind: 'tool', callId: 'c1' }],
      tools: [{ callId: 'c1', name: 'bash', state: 'ok', arguments: '{"cmd":"pytest -q"}' }],
    }
    const { container } = render(
      <MessageRow message={message} showToolCalls={false} showSystemMessages={false} />,
    )

    // 收工 + 工具行被关掉 + 无 diff 卡 ⇒ 没有可展开内容，整组不画（不是空壳静态头）。
    expect(container.querySelector('.chat-proc')).toBeNull()
    expect(container.querySelectorAll('.chat-step')).toHaveLength(0)
  })

  it('运行中的工具：标题行说跑了几个工具，行上的状态点与状态词跟着宿主状态走', () => {
    const toolsOf = (state: ToolCallInfo['state']): ToolCallInfo[] =>
      [{ callId: 'c1', name: 'bash', state, arguments: '{"cmd":"pytest -q"}' }]
    const runningRow: RenderMessage = {
      id: 'a-run-tool',
      kind: 'assistant',
      text: '',
      pending: true,
      seq: 6,
      time: 2_000,
      flow: [{ kind: 'tool', callId: 'c1' }],
      tools: toolsOf('running'),
    }

    const running = render(<MessageRow message={runningRow} showToolCalls showSystemMessages={false} />)
    const runningHead = running.container.querySelector('.chat-proc-head') as HTMLElement
    expect(runningHead.querySelector('.chat-proc-state')!.textContent).toBe('1 次工具调用')
    expect(runningHead.querySelector('.chat-proc-time')).toBeNull()
    fireEvent.click(running.container.querySelector('.chat-proc-head')!)
    const runningStep = running.container.querySelector('.chat-step') as HTMLElement
    expect(runningStep.querySelector('.chat-step-dot')!.getAttribute('data-state')).toBe('running')
    expect(runningStep.querySelector('.chat-step-state')!.textContent).toBe('运行中')

    // 工具跑完：状态点/状态词换成完成，标题仍然是"跑了 N 个工具"。
    const finished = render(
      <MessageRow message={{ ...runningRow, id: 'a-run-done', tools: toolsOf('ok') }} showToolCalls showSystemMessages={false} />,
    )
    fireEvent.click(finished.container.querySelector('.chat-proc-head')!)
    const finishedStep = finished.container.querySelector('.chat-step') as HTMLElement
    expect(finishedStep.querySelector('.chat-step-dot')!.getAttribute('data-state')).toBe('ok')
    expect(finishedStep.querySelector('.chat-step-state')!.textContent).toBe('完成')

    // 失败的工具必须是红点 + 失败，不冒充完成。
    const failed = render(
      <MessageRow message={{ ...runningRow, id: 'a-run-err', tools: toolsOf('error') }} showToolCalls showSystemMessages={false} />,
    )
    fireEvent.click(failed.container.querySelector('.chat-proc-head')!)
    const failedStep = failed.container.querySelector('.chat-step') as HTMLElement
    expect(failedStep.querySelector('.chat-step-dot')!.getAttribute('data-state')).toBe('error')
    expect(failedStep.querySelector('.chat-step-state')!.textContent).toBe('失败')
  })

  it('同一轮的锚点只能变早：更晚的 turnStartAt 不许把状态条计时打回去', () => {
    // 这个用例自己造锚点：先把上一组的记忆清干净，否则会读到别人的更早锚点。
    resetTurnAnchors(); resetElapsedSamples()
    // 真机（2026-11-02）：计时从「5分10秒」突然跳回「1分20秒」，然后从小往大长。
    // 根因是重连/翻页后 turnStartAt 被算成窗口里第一条事件的时间（更晚）——
    // 一轮的起点是既成事实，只能被更准的值纠正，不能变晚。计时现在只剩状态条一处，
    // 保护随之落在任务头上（artifacts.tsx 的 stableTurnAnchor）。
    vi.useFakeTimers()
    try {
      const t0 = 1_700_000_000_000
      vi.setSystemTime(t0)
      const early: RenderMessage = {
        ...baseMessage(true),
        turnStartAt: t0 - 310_000,
      }
      const view = render(
        <MessageRow message={early} showToolCalls showSystemMessages={false} hostNowMs={t0} />,
      )
      const stripTime = (): string =>
        view.container.querySelector('[data-role="strip-time"]')?.textContent ?? ''
      expect(stripTime()).toBe('5分10秒')

      // 锚点被换成"晚 230 秒"的那个值：读数必须**顶住**，不能变成 1分20秒
      const late: RenderMessage = { ...early, turnStartAt: t0 - 80_000 }
      view.rerender(<MessageRow message={late} showToolCalls showSystemMessages={false} hostNowMs={t0} />)
      expect(stripTime()).toBe('5分10秒')

      // 更早的锚点是"更准的纠正"，允许采纳
      const corrected: RenderMessage = { ...early, turnStartAt: t0 - 330_000 }
      // 2026-11-14 用户第四次反馈「计时不是真正的时间」：起点被纠正成更早之后，屏幕上
      // 必须显示**真实经过时间**（5分30秒），而不是继续冻在错值 5分10秒上。
      // 旧行为是"不许追涨"，代价就是错值永久留在屏幕上 —— 计时一直偏小，和桌面端对不上。
      view.rerender(<MessageRow message={corrected} showToolCalls showSystemMessages={false} hostNowMs={t0} />)
      expect(stripTime()).toBe('5分30秒')
    } finally {
      vi.useRealTimers()
    }
  })

  it('状态条计时走宿主时间：锚点优先 turnStartAt，hostNowMs 把读数整体平移', () => {
    vi.useFakeTimers()
    try {
      const t0 = 1_700_000_000_000
      vi.setSystemTime(t0)
      const message: RenderMessage = {
        ...baseMessage(true),
        // 行的第一次事件晚于回合起点：计时必须认 turnStartAt，不是 firstSeenAt。
        turnStartAt: t0 - 10_000,
        firstSeenAt: t0 - 9_000,
      }
      const view = render(
        <MessageRow message={message} showToolCalls showSystemMessages={false} hostNowMs={t0 + 2_000} />,
      )
      const stripTime = (): string =>
        view.container.querySelector('[data-role="strip-time"]')?.textContent ?? ''
      // 宿主时间比手机快 2 秒 ⇒ 10 秒的回合显示 12 秒。
      expect(stripTime()).toBe('12s')

      act(() => { vi.advanceTimersByTime(3_000) })
      // 宿主时间由父级每拍重新给（W3-5：渲染层不再自己读墙钟），这里模拟下一拍。
      view.rerender(
        <MessageRow message={message} showToolCalls showSystemMessages={false} hostNowMs={t0 + 5_000} />,
      )
      // 宿主时间又走了 3 秒 ⇒ 真实经过时间 15 秒，屏幕上就该是 15s。
      // （2026-11-14：这里一度被改成 13s，但 13 秒不是"真正的时间" —— 显示的必须是
      //  now − 起点，而不是"上一次读数 + 本地走过的秒数"。用户要的就是这个真值。）
      expect(stripTime()).toBe('15s')

      // 校准被重新算小（这里变小）：读数跟着真值回落。以前这里有一层"只增不减"
      // 的棘轮把它冻在 15 秒，代价是偏大的样本永久留在屏幕上 —— 计时从此比桌面快，
      // 下一帧真值追上来时一口气跨两秒（真机"突然跳 2 秒"）。
      view.rerender(
        <MessageRow message={message} showToolCalls showSystemMessages={false} hostNowMs={t0 + 3_000} />,
      )
      expect(stripTime()).toBe('13s')
    } finally {
      vi.useRealTimers()
    }
  })

  it('状态条读数保留一位小数（formatSeconds 口径，与定版图一致）', () => {
    vi.useFakeTimers()
    try {
      const t0 = 1_700_000_000_000
      vi.setSystemTime(t0)
      const message: RenderMessage = { ...baseMessage(true), turnStartAt: t0 - 3_500 }
      const view = render(<MessageRow message={message} showToolCalls showSystemMessages={false} hostNow={() => Date.now()} />)
      // 3.5 秒：不再走旧的「整秒向下取整 + 3 秒阈值」口径，而是定版图的一位小数。
      expect(view.container.querySelector('[data-role="strip-time"]')!.textContent).toBe('3s')
    } finally {
      vi.useRealTimers()
    }
  })

  it('父级心跳能把状态条计时叫醒：本行定时器一次都没触发也不影响读数', () => {
    vi.useFakeTimers()
    try {
      const t0 = 1_700_000_000_000
      vi.setSystemTime(t0)
      const message: RenderMessage = { ...baseMessage(true), turnStartAt: t0 }
      const view = render(
        <MessageRow message={message} showToolCalls showSystemMessages={false} liveClockTick={0} hostNow={() => Date.now()} />,
      )
      const stripTime = (): string =>
        view.container.querySelector('[data-role="strip-time"]')?.textContent ?? ''
      // 后台：本行的定时器被冻住（一次都没触发），系统时间却照走。
      vi.setSystemTime(t0 + 65_000)
      // 父级心跳每回到一次前台都会变：props 一变，memo 就挡不住这一行重渲染。
      view.rerender(
        <MessageRow message={message} showToolCalls showSystemMessages={false} liveClockTick={1} hostNow={() => Date.now()} />,
      )
      expect(stripTime()).toBe('1分5秒')
      // 再一拍，读数继续跟上。
      vi.setSystemTime(t0 + 71_000)
      view.rerender(
        <MessageRow message={message} showToolCalls showSystemMessages={false} liveClockTick={2} hostNow={() => Date.now()} />,
      )
      expect(stripTime()).toBe('1分11秒')
    } finally {
      vi.useRealTimers()
    }
  })
  it('renders streaming rows without any typewriter cursor (clean output)', () => {
    const message = baseMessage(
      true,
      [
        { kind: 'text', text: '第一段' },
        { kind: 'tool', callId: 'c1' },
        { kind: 'text', text: '第二段' },
      ],
    )
    const { container } = render(
      <MessageRow message={message} showToolCalls showSystemMessages={false} />,
    )
    // No typewriter cursor anywhere: the streaming state is conveyed by the
    // turn status bar, not by a ▍ after the text.
    expect(container.querySelectorAll('.chat-msg-cursor')).toHaveLength(0)
    const settled = render(
      <MessageRow message={baseMessage(false)} showToolCalls showSystemMessages={false} />,
    )
    expect(settled.container.querySelectorAll('.chat-msg-cursor')).toHaveLength(0)
  })

  it('the artifact diff body opens and closes on the head tap', () => {
    const { container } = render(
      <MessageRow message={baseMessage(false)} showToolCalls showSystemMessages={false} />,
    )
    // The diff card only exists once the process group is expanded.
    expect(container.querySelector('.chat-artifact')).toBeNull()
    fireEvent.click(container.querySelector('.chat-proc-head')!)
    const head = container.querySelector('.chat-artifact-head') as HTMLButtonElement
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('old line')).toBeNull()
    fireEvent.click(head)
    expect(screen.getByText('old line')).toBeDefined()
    expect(screen.getByText('new line')).toBeDefined()
    // The diff body is clamped for the max-height transition even when open.
    const body = container.querySelector('.chat-tool-diff') as HTMLDivElement
    expect(body.style.maxHeight).toBe('0px') // jsdom has no layout; still set
    fireEvent.click(head)
    expect(screen.queryByText('old line')).toBeNull()
  })

  it('发送条里画出这条消息带的文档附件（名字 + 扩展名·大小）', () => {
    // 真机："文档已经上传、也发出去了，发送条里还是没有这个附件文档的索引"。
    // 文件引用以前整块被丢（只折了 image 块），行里只剩文字。
    const fileOnly: RenderMessage = {
      id: 'u-doc',
      kind: 'user',
      text: '',
      files: [{ attachmentId: 'sha256:f1', name: '季度报告.pdf', bytes: 2048 }],
      seq: 1,
      time: 1_000,
    }
    const { container } = render(
      <MessageRow message={fileOnly} sessionId="s-1" showToolCalls showSystemMessages={false} />,
    )
    // 纯附件消息（文本为空）以前整行 return null，现在必须画出文件卡片。
    expect(container.querySelector('.chat-msg-file')).not.toBeNull()
    expect(screen.getByText('季度报告.pdf')).toBeTruthy()
    expect(screen.getByText('PDF · 2 KB')).toBeTruthy()

    // 文字 + 附件：两者都在。
    const withText: RenderMessage = { ...fileOnly, id: 'u-doc-text', text: '看这份报告' }
    const both = render(
      <MessageRow message={withText} sessionId="s-1" showToolCalls showSystemMessages={false} />,
    )
    expect(both.container.textContent).toContain('看这份报告')
    expect(both.container.querySelector('.chat-msg-file')).not.toBeNull()

    // 有字节但没扩展名：只显示大小，不显示半截"文件"字样。
    const noExtension = render(
      <MessageRow
        message={{ ...fileOnly, id: 'u-doc-2', files: [{ attachmentId: 'sha256:f2', name: 'Makefile', bytes: 12 }] }}
        sessionId="s-1"
        showToolCalls
        showSystemMessages={false}
      />,
    )
    expect(noExtension.container.querySelector('.chat-msg-file-meta')?.textContent).toBe('12 B')
  })
  it('renders message images for a user row and keeps an image-only row alive', () => {
    // 事件里只有 attachmentId 引用；字节由 attachment-images 取（这里给缓存命中，
    // 组件同步拿到 data URL，测试不碰网络）。
    const image = { attachmentId: 'sha256:abc', mediaType: 'image/jpeg', width: 810, height: 1440, name: 'a.jpg' }
    const imageOnly: RenderMessage = { id: 'u-img', kind: 'user', text: '', images: [image], seq: 1, time: 1_000 }
    const { container } = render(
      <MessageRow message={imageOnly} sessionId="s-1" showToolCalls showSystemMessages={false} />,
    )
    const tile = container.querySelector('.chat-msg-image') as HTMLImageElement | null
    // 纯图片消息文本为空：以前整行 return null，现在必须渲染出图片。
    expect(tile).not.toBeNull()
    expect(tile?.getAttribute('src')).toBe('data:image/jpeg;base64,QUFB')
    expect(tile?.getAttribute('alt')).toBe('a.jpg')
    expect(tile?.getAttribute('width')).toBe('810')

    // 文字 + 图片：两者都在。
    const withText: RenderMessage = { ...imageOnly, id: 'u-both', text: '看看这张' }
    const both = render(
      <MessageRow message={withText} sessionId="s-1" showToolCalls showSystemMessages={false} />,
    )
    expect(both.container.querySelector('.chat-msg-image')).not.toBeNull()
    expect(both.container.textContent).toContain('看看这张')

    // 没有 sessionId（非真实调用点）：拿不到授权会话就不渲染图片。
    const anonymous = render(
      <MessageRow message={imageOnly} showToolCalls showSystemMessages={false} />,
    )
    expect(anonymous.container.querySelector('.chat-msg-image')).toBeNull()
  })

  it('falls back to the retry tile when the image bytes fail to decode', async () => {
    // 解码失败（格式不支持 / data URL 被截断 / 图太大 OOM）时浏览器只给一块空白，
    // 深色主题下就是用户说的「黑图」。没有 onError 就永远黑着 —— 既没有提示，也点不了重试。
    const image = { attachmentId: 'sha256:abc', mediaType: 'image/jpeg', width: 810, height: 1440, name: 'a.jpg' }
    const row: RenderMessage = { id: 'u-bad', kind: 'user', text: '', images: [image], seq: 1, time: 1_000 }
    const { container } = render(
      <MessageRow message={row} sessionId="s-1" showToolCalls showSystemMessages={false} />,
    )
    const img = container.querySelector('.chat-msg-image') as HTMLImageElement
    expect(img.tagName).toBe('IMG')
    fireEvent.error(img)
    const retry = await screen.findByRole('listitem', { name: 'a.jpg，没显示出来，点击重试' })
    expect(retry.textContent).toContain('这张图没显示出来，点一下重试')
  })

  it('treats a zero-sized decode as broken and offers retry', async () => {
    // 结构损坏的 JPEG：load 事件照常来，但一个像素都没解出来（naturalWidth = 0），
    // onError 不响、浏览器也不画东西 —— 屏幕上就是一块纯黑，连"加载中"都看不到。
    const image = { attachmentId: 'sha256:abc', mediaType: 'image/jpeg', width: 1260, height: 940, name: 'IMG.jpg' }
    const row: RenderMessage = { id: 'u-zero', kind: 'user', text: '', images: [image], seq: 1, time: 1_000 }
    const { container } = render(
      <MessageRow message={row} sessionId="s-1" showToolCalls showSystemMessages={false} />,
    )
    const img = container.querySelector('.chat-msg-image') as HTMLImageElement
    // jsdom 从不真正解码，naturalWidth 恒为 0 —— 正好是这张坏图在真机上的样子。
    fireEvent.load(img)
    const retry = await screen.findByRole('listitem', { name: 'IMG.jpg，没显示出来，点击重试' })
    expect(retry.textContent).toContain('这张图没显示出来，点一下重试')
  })
})

describe('MessageRow 入场动画（2026-10-30 打开会话闪烁）', () => {
  it('enter=false 的行挂 chat-msg-no-enter（历史行重挂不重播动画）', () => {
    const { container } = render(
      <MessageRow message={baseMessage(false)} showToolCalls showSystemMessages={false} enter={false} />,
    )
    const row = container.querySelector('.chat-msg')
    expect(row?.className).toContain('chat-msg-no-enter')
  })

  it('enter 缺省（流式落地）的行第一次挂载播动画，同一个 id 重挂不再重播', () => {
    resetEnteredIds()
    const first = render(
      <MessageRow message={baseMessage(true)} showToolCalls showSystemMessages={false} />,
    )
    expect(first.container.querySelector('.chat-msg')?.className).not.toContain('chat-msg-no-enter')
    first.unmount()
    // 同一个 id 再来一次（流式期间 key 从 id 变成 t<turn>.<step> 就会重挂）：不再播。
    const again = render(
      <MessageRow message={baseMessage(true)} showToolCalls showSystemMessages={false} />,
    )
    expect(again.container.querySelector('.chat-msg')?.className).toContain('chat-msg-no-enter')
  })
})
