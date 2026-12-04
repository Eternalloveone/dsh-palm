// @vitest-environment node
/**
 * 换页时的保留判据（2026-12-04 根治）。
 *
 * 现场：那一轮的过程卡还在、正文没了。日志里有正文（turn 5 step 7，1677 字），
 * 折叠/去重链回放也一路留着它 —— 丢在"页替换屏幕行集"这一下：旧判据只保留
 * "比页首更早"的行，页覆盖范围内页里没有的行一律丢。而页（宿主窗口缓存）会比屏幕旧
 * （push 漏了最后几帧），于是它漏掉的那段正文被静默抹掉。
 *
 * 新判据按覆盖关系：
 *   · 页里没有任何一行覆盖它（`startSeq..seq`）→ 页没表达这段事件 = 漏帧 → 保留；
 *   · 页有行覆盖它，或页里已有同身份的行 → 页已表达 → 不重复保留（不制造双份）。
 */
import { describe, expect, it } from 'vitest'
import { preferRicherRows, type RenderMessage } from './messages.ts'

const row = (part: Partial<RenderMessage> & { id: string; seq: number }): RenderMessage => ({
  kind: 'assistant',
  text: '',
  time: 0,
  ...part,
} as RenderMessage)

const idsOf = (rows: readonly RenderMessage[]): string[] => rows.map(item => item.id)

describe('换页保留判据', () => {
  it('页比屏幕旧（漏了最后一帧）：屏上的正文不能被抹掉', () => {
    const body = row({ id: 'body', seq: 1294, turn: 5, step: 7, text: '按你的意思改了两处…' })
    const tool = row({ id: 'tool', seq: 1290, turn: 5, step: 6 })
    const previous = [row({ id: 'user', kind: 'user', seq: 1270 }), tool, body]

    // 宿主窗口缓存在 1290 停住：页里只有用户那句 + 工具那步
    const page = [row({ id: 'user', kind: 'user', seq: 1270 }), tool]

    const merged = preferRicherRows(previous, page)

    expect(idsOf(merged)).toContain('body')
    expect(merged.find(item => item.id === 'body')?.text).toContain('按你的意思改了两处')
  })

  it('页覆盖了那段却没有它（中间漏一段）：也保留', () => {
    const gap = row({ id: 'gap', seq: 1294, turn: 5, step: 7, text: '中间那段' })
    const previous = [row({ id: 'a', seq: 1290, turn: 5, step: 6 }), gap, row({ id: 'b', seq: 1300, turn: 5, step: 8 })]
    // 页跨过 1294 却没有这一行（startSeq..seq 都不覆盖它）
    const page = [
      row({ id: 'a2', seq: 1290, turn: 5, step: 6 }),
      row({ id: 'b2', seq: 1300, turn: 5, step: 8 }),
    ]

    const merged = preferRicherRows(previous, page)

    expect(idsOf(merged)).toContain('gap')
  })

  it('页把这一轮并成一行（覆盖到 1294）：不重复保留那几步', () => {
    const steps = [
      row({ id: 's4', seq: 1276, turn: 5, step: 4 }),
      row({ id: 's5', seq: 1283, turn: 5, step: 5 }),
      row({ id: 's7', seq: 1294, turn: 5, step: 7, text: '正文' }),
    ]
    // 页给的是"整轮一行"：startSeq 1276 覆盖到 1294
    const coalesced = row({ id: 'whole', seq: 1294, startSeq: 1276, turn: 5, step: 7, text: '正文' })

    const merged = preferRicherRows(steps, [coalesced])

    expect(merged).toHaveLength(1)
    expect(merged[0]!.id).toBe('whole')
  })

  it('页里整轮都不在了（压缩检查点之后）：不许把旧行捞回来', () => {
    const old = row({ id: 'old', seq: 100, turn: 3, text: '早被压缩掉的' })
    const page = [row({ id: 'new', seq: 900, turn: 9 })]
    // 页首 seq 900 > 旧行 100：位置判据保留的是"更早的历史"，这条另有用例守；这里只确认
    // 同轮替换的情形不会把"页里没有任何一行的轮"当成漏帧捞回来。
    const merged = preferRicherRows([old, row({ id: 'mid', seq: 500, turn: 6 })], page)

    expect(idsOf(merged)).toContain('new')
    // 更早的行按既有规则保留（页首之前的窗口外历史），但不会重复出现
    expect(idsOf(merged).filter(id => id === 'old')).toHaveLength(1)
  })

  it('屏幕比页新且页是完整尾页：不产生双份', () => {
    const same = row({ id: 'x', seq: 10, turn: 1, step: 1, text: '一样的内容' })
    const merged = preferRicherRows([same], [row({ id: 'x', seq: 10, turn: 1, step: 1, text: '一样的内容' })])

    expect(merged).toHaveLength(1)
  })
})
