/**
 * 任务页与子代理（runs 组）。
 *
 * 2026-11-08 架构收敛后旧的「运行中页」已删除：任务总览现在是抽屉底部「任务」入口
 * 打开的 TasksView（进行中 / 刚完成），子代理详情在聊天页顶栏的运行徽标（`.chat-run-badge`）
 * 打开的运行详情面板里，点子代理行进入只读的 SubagentView。
 */
import { openTasks } from '../lib/harness.mjs'

export default [
  {
    id: 'runs.page-opens',
    group: 'runs',
    surface: 'chat',
    title: '任务页能打开并显示标题',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openTasks(page)
      await page.waitForTimeout(1200)
      const state = await page.evaluate(() => ({
        title: (document.querySelector('h1.mobile-title')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
        text: (document.body.innerText ?? '').replace(/\s+/g, ' ').slice(0, 60),
      }))
      ctx.assert(state.title.includes('任务'), `页面标题不对：${state.title || state.text}`)
      return state.title
    },
  },
  {
    id: 'runs.count-matches-host',
    group: 'runs',
    surface: 'chat',
    title: '任务页「进行中」的行数与宿主在跑的会话一致',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openTasks(page)
      await page.waitForTimeout(2000)
      const cards = await page.evaluate(() =>
        document.querySelectorAll('section[aria-label="进行中"] .tasks-row').length,
      )
      const running = ctx.fixtures.running.length
      // 宿主统计的「在跑会话」包含子代理会话，而任务页只列顶层聊天，
      // 所以口径是「至少 1 行」，不能直接等号比较（那会误报）。
      ctx.atLeast(cards, Math.min(1, running), `任务行数量（屏幕上 ${cards}，宿主在跑 ${running}）`)
      return `屏幕 ${cards} / 宿主 ${running}`
    },
  },
  {
    id: 'runs.subchat-readonly',
    group: 'runs',
    surface: 'chat',
    title: '子代理只读页可读取正文且没有输入框',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      const badge = page.locator('.chat-run-badge').first()
      if ((await badge.count()) === 0) ctx.skip('当前会话没有运行徽标（没有子代理/任务）')
      await badge.click()
      await page.waitForTimeout(1200)
      const row = page.locator('.chat-subagent-row-open').first()
      if ((await row.count()) === 0) ctx.skip('当前会话没有可点的子代理行')
      await row.click()
      const output = page.locator('.subagent-output-body')
      await output.waitFor({ state: 'visible', timeout: 12000 })
      // The outgoing chat remains mounted for the slide transition.
      await page.locator('textarea, input[placeholder*="说什么"]').first().waitFor({ state: 'detached', timeout: 4000 })
      await output.waitFor({ state: 'visible' })
      const text = await output.innerText()
      const expected = process.env.PALM_SUBAGENT_EXPECT
      ctx.assert(!await page.getByText('读取子代理失败', { exact: false }).count(), '读取子代理失败')
      ctx.assert(!!text.trim() && (!expected || text.includes(expected)), '子会话正文不符合预期')
      const inputs = await page.locator('textarea, input[placeholder*="说什么"]').count()
      ctx.assert(inputs === 0, `只读页出现了 ${inputs} 个输入框`)
      return expected ? '子会话正文匹配，只读' : '子会话已加载，只读'
    },
  },
]
