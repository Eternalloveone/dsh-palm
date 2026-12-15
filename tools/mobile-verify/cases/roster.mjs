/**
 * 会话抽屉（roster 组）。
 *
 * 2026-11-08 起手机端改成「单一会话页 + 抽屉」：`/m/` 启动后直接进最近一个会话，
 * 原来独立的「工作区首页 / 会话列表页」已经删掉。这里测的是聊天页左上的 ☰ 打开的抽屉
 * （旧用例还在找列表页上的「设置」/「模式说明」入口，已随页面一起下线）。
 */
import { openDrawer } from '../lib/harness.mjs'

/** 抽屉范围内的可点控件：与聊天页同口径，`::after` 扩出来的命中区也算。 */
function drawerTargets(page, threshold) {
  return page.evaluate((min) => {
    const drawer = document.querySelector('.palm-drawer')
    if (drawer === null) return { found: false, bad: [] }
    const bad = []
    for (const el of drawer.querySelectorAll('button,[role="button"],[role="switch"],a')) {
      const rect = el.getBoundingClientRect()
      if (rect.height === 0) continue
      const after = getComputedStyle(el, '::after')
      const padded = after !== null && after.content !== 'none' && after.content !== '' && (after.inset ?? '') !== '' && after.inset !== 'auto'
      if (padded) continue
      const big = min === 40
        ? (rect.width >= 40 && rect.height >= 40) || (rect.width >= 200 && rect.height >= 34)
        : rect.width >= 30 && rect.height >= 30
      if (big) continue
      bad.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 14)}`)
    }
    return { found: true, bad: bad.slice(0, 6) }
  }, threshold)
}

export default [
  {
    id: 'roster.home-loads',
    group: 'roster',
    surface: 'chat',
    title: '会话抽屉能打开并显示工作区名',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openDrawer(page)
      const state = await page.evaluate(() => {
        const drawer = document.querySelector('.palm-drawer')
        if (drawer === null) return { found: false }
        return {
          found: true,
          ws: (drawer.querySelector('.palm-drawer-ws')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
          text: (drawer.innerText ?? '').replace(/\s+/g, ' ').slice(0, 60),
        }
      })
      ctx.assert(state.found === true, '抽屉没有打开')
      ctx.assert((state.ws ?? '').length > 0, `抽屉没有工作区名：${state.text ?? ''}`)
      return state.ws.slice(0, 30)
    },
  },
  {
    id: 'roster.sessions-list',
    group: 'roster',
    surface: 'chat',
    title: '抽屉里的会话列表有内容',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openDrawer(page)
      const state = await page.evaluate(() => ({
        rows: document.querySelectorAll('.palm-drawer .palm-drawer-row').length,
        text: (document.querySelector('.palm-drawer')?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 60),
      }))
      ctx.atLeast(state.rows, 1, '抽屉会话行数')
      return state.text.slice(0, 40)
    },
  },
  {
    id: 'roster.no-test-section',
    group: 'roster',
    surface: 'chat',
    title: '界面不再出现「测试项目」分区',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openDrawer(page)
      const out = await page.evaluate(() => {
        const text = (document.body.innerText ?? '').replace(/\s+/g, ' ')
        return {
          hasTestSection: text.includes('测试项目'),
          emptyTestPlaceholder: text.includes('暂无测试项目'),
        }
      })
      ctx.assert(out.hasTestSection === false, '界面仍然出现「测试项目」')
      ctx.assert(out.emptyTestPlaceholder === false, '界面仍然出现「暂无测试项目」占位')
      return '无测试项目分区'
    },
  },
  {
    id: 'roster.no-tiny-targets',
    group: 'roster',
    surface: 'chat',
    title: '抽屉里没有小于 30px 的可点控件',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openDrawer(page)
      const result = await drawerTargets(page, 30)
      ctx.assert(result.found === true, '抽屉没有打开')
      ctx.equals(result.bad.length, 0, `过小控件：${result.bad.join(' / ') || '无'}`)
      return '0 个'
    },
  },
  {
    // 真机清单第 5 项的跨页版本：聊天页有 entry.touch-targets-40，这里补齐抽屉。
    // 口径与聊天页那条一致：判 40px、认 ::after 扩出来的命中区、整行宽控件不算。
    id: 'roster.touch-targets-40',
    group: 'roster',
    surface: 'chat',
    title: '抽屉里可点区 ≥40px',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openDrawer(page)
      const result = await drawerTargets(page, 40)
      ctx.assert(result.found === true, '抽屉没有打开')
      ctx.equals(result.bad.length, 0, `可点区不足：${result.bad.join(' / ') || '无'}`)
      return '0 个'
    },
  },
]
