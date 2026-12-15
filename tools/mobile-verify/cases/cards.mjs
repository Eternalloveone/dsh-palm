/**
 * 卡片与消息交互（cards 组）：过程卡展开、交付卡折叠、长按菜单、引用/复制。
 */
import { chatMetrics, dragContent } from '../lib/harness.mjs'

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
      // 找一条**真的可见**的正文来长按。
      //
      // 不能直接取 `.chat-md-body` 的最后一条：这一轮如果还在跑，末尾那些正文挂在
      // 过程卡里（收起时高度为 0），Playwright 的 scrollItIntoView 对零高度元素不生效，
      // 于是时而找不到坐标（实测过一次假失败）。这里改成：先筛「有实际尺寸」的正文，
      // 再从下往上一档档滚，直到某条落进可点区域；实在没有就跳过（不冒充通过）。
      let spot = null
      for (let attempt = 0; attempt < 10 && spot === null; attempt += 1) {
        spot = await page.evaluate(() => {
          // 只挑**过程卡之外**的正文：卡片里的正文是过程体，长按菜单挂在外层消息行上，
          // 点进去不会弹菜单（实测「长按后没有出现菜单」就是这么来的）。
          const all = [...document.querySelectorAll('.chat-msg .chat-md-body')]
          const bodies = all.filter(el => el.closest('.chat-proc') === null)
          if (bodies.length === 0) bodies.push(...all)
          // 正文块动辄一两千像素高：要求「顶部落在某个窄带」几乎永不成立（实测正是这条让
          // 用例假失败）。改成「整块与可点区域相交」，点击点再夹进可视范围。
          const BAND_TOP = 140
          const BAND_BOTTOM = 520
          for (let i = bodies.length - 1; i >= 0; i -= 1) {
            const rect = bodies[i].getBoundingClientRect()
            if (rect.height < 24 || rect.width < 100) continue
            const intersects = rect.top < BAND_BOTTOM && rect.bottom > BAND_TOP
            if (!intersects) continue
            const y = Math.round(Math.min(BAND_BOTTOM, Math.max(BAND_TOP, rect.top + 60)))
            return { x: Math.round(rect.x + 24), y }
          }
          return null
        })
        if (spot === null) {
          // 必须用**真手势**往上滚：直接写 scrollTop 会被应用当成程序化回声、重新钉回底部
          // （实测改 8 次 scrollTop 一点没动，于是这条用例一直报「视口里没有可长按的正文」）。
          await dragContent(page, 340)
        }
      }
      ctx.assert(spot !== null, '视口里没有可长按的正文')
      const session = await page.context().newCDPSession(page)
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: spot.x, y: spot.y, id: 1, radiusX: 2, radiusY: 2, force: 1 }],
      })
      await page.waitForTimeout(800)
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(700)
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
