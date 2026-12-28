/**
 * 卡片与消息交互（cards 组）：过程卡展开、交付卡折叠、长按菜单、引用/复制。
 */
import { chatMetrics, longPressVisibleMessage } from '../lib/harness.mjs'

export default [
  {
    id: 'cards.proc-expand',
    group: 'cards',
    surface: 'chat',
    title: '点过程条头能展开/收起',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      const info = await page.evaluate(async () => {
        const heads = [...document.querySelectorAll('.chat-proc-head')]
        const target = heads[Math.max(0, heads.length - 2)] ?? heads[0]
        if (target === undefined) return { error: '没有过程条' }
        const read = () => ({
          aria: target.getAttribute('aria-expanded'),
          lines: target.parentElement?.querySelectorAll('.chat-proc-line').length ?? 0,
        })
        const before = read()
        target.click()
        await new Promise(resolve => setTimeout(resolve, 400))
        const opened = read()
        target.click()
        await new Promise(resolve => setTimeout(resolve, 400))
        const closed = read()
        return { before, opened, closed }
      })
      ctx.assert(info.error === undefined, info.error ?? '未知错误')
      const changed = info.before.aria !== info.opened.aria || info.before.lines !== info.opened.lines
      ctx.assert(changed, `点击没有改变展开状态（${JSON.stringify(info.before)} → ${JSON.stringify(info.opened)}）`)
      return `${info.before.aria}/${info.before.lines} → ${info.opened.aria}/${info.opened.lines}`
    },
  },
  {
    // 2026-11-13 交付卡改成「卡片 + 看全部改动 ›」：旧的 .chat-turn-tail-head（折叠头）已删除，
    // 原用例找它 → 报「没有交付卡」跳过（2026-12-15 修正：卡片在，是选择器过时）。
    id: 'cards.delivery-head-tap-size',
    group: 'cards',
    surface: 'chat',
    title: '交付卡存在，卡片头有内容，「看全部改动」可点（热区达标）',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      const state = await page.evaluate(() => {
        const card = document.querySelector('.chat-turn-tail.palm-delivery')
        if (card === null) return { found: false }
        const head = card.querySelector('.palm-delivery-head')
        const more = card.querySelector('.palm-delivery-foot .palm-delivery-more')
        if (head === null || more === null) return { found: true, head: false }
        more.scrollIntoView({ block: 'center' })
        const h = head.getBoundingClientRect()
        const m = more.getBoundingClientRect()
        const after = getComputedStyle(more, '::after')
        const padded = after.content !== 'none' && after.content !== '' && after.inset !== '' && after.inset !== 'auto'
        const at = document.elementFromPoint(m.left + m.width / 2, m.top + m.height / 2)
        return {
          found: true,
          head: true,
          headH: Math.round(h.height),
          w: Math.round(m.width),
          h: Math.round(m.height),
          padded,
          hit: at !== null && (at === more || more.contains(at)),
          label: (more.textContent ?? '').replace(/\s+/g, ' ').trim(),
        }
      })
      ctx.assert(state.found === true, '当前会话没有交付卡（.chat-turn-tail.palm-delivery）')
      ctx.assert(state.head === true, '交付卡缺少头部或「看全部改动」按钮')
      ctx.atLeast(state.headH, 30, `交付卡头部高度（${state.headH}）`)
      ctx.assert(state.label.includes('看全部改动'), `按钮文案不对：${state.label}`)
      // 视觉高 24px，但 ::after 上下各扩 8px ⇒ 命中区 40px（见 370-v21.css）。
      ctx.assert(state.padded === true || state.h >= 30, `「看全部改动」热区 ${state.w}x${state.h} 且没有 ::after 扩展`)
      ctx.assert(state.hit === true, '「看全部改动」被别的元素压住，点不到')
      return `${state.w}x${state.h}${state.padded ? ' + ::after 命中区' : ''}`
    },
  },
  {
    // 旧用例点 .chat-turn-tail-head 折叠交付卡；新卡没有折叠，改成它真正的交互：
    // 点「看全部改动」→ 交付详情页（.palm-dd-*）→ 返回。
    id: 'cards.delivery-toggle',
    group: 'cards',
    surface: 'chat',
    title: '交付卡「看全部改动」能打开交付详情，返回后原会话还在',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      const more = page.locator('.chat-turn-tail.palm-delivery .palm-delivery-foot .palm-delivery-more').first()
      ctx.assert((await more.count()) > 0, '当前会话没有交付卡')
      await more.scrollIntoViewIfNeeded()
      await more.click()
      await page.waitForTimeout(900)
      const opened = await page.evaluate(() => ({
        title: (document.querySelector('h1.mobile-title')?.textContent ?? '').trim(),
        groups: document.querySelectorAll('.palm-dd-group').length,
        rows: document.querySelectorAll('.palm-dd-row').length,
      }))
      ctx.assert(opened.title.includes('交付详情'), `没打开交付详情（标题：${opened.title || '空'}）`)
      ctx.atLeast(opened.groups, 1, '交付详情的分组数')
      ctx.atLeast(opened.rows, 1, '交付详情的文件行数')
      await page.locator('[aria-label="返回"]').first().click()
      await page.waitForTimeout(900)
      const back = await page.evaluate(() => ({
        rows: document.querySelectorAll('[data-message-id]').length,
        card: document.querySelectorAll('.chat-turn-tail.palm-delivery').length,
      }))
      ctx.atLeast(back.rows, 1, '返回后聊天行数')
      ctx.atLeast(back.card, 1, '返回后交付卡还在')
      return `交付详情 ${opened.groups} 组 / ${opened.rows} 行 → 返回 ${back.rows} 行`
    },
  },
  {
    id: 'cards.long-press-menu',
    group: 'cards',
    surface: 'chat',
    title: '长按消息正文出现操作菜单',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      ctx.assert(await longPressVisibleMessage(page), '视口里没有可长按的正文')
      const menu = await page.evaluate(() => {
        const el = document.querySelector('.ctx-menu')
        return el === null ? null : [...el.querySelectorAll('button')].map(button => (button.textContent ?? '').trim())
      })
      ctx.assert(menu !== null, '长按后没有出现菜单')
      ctx.atLeast(menu.length, 3, `菜单项数量（${menu.join('/')}）`)
      await page.keyboard.press('Escape')
      return menu.join('/')
    },
  },
  {
    id: 'cards.elapsed-sane',
    group: 'cards',
    surface: 'chat',
    title: '过程卡用时不是 NaN/负值/零点',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      const times = await page.evaluate(() =>
        [...document.querySelectorAll('.chat-proc-time')].map(el => (el.textContent ?? '').trim()).slice(-6),
      )
      for (const text of times) {
        ctx.assert(!/NaN|undefined|^-/.test(text), `异常用时文案：${text}`)
      }
      return times.join(' / ') || '（无用时文案）'
    },
  },
]
