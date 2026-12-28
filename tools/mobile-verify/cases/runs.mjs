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
    title: '任务页的运行会话与宿主实时一致，含转入待处理的会话',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openTasks(page)
      await page.locator('.tasks-filters').waitFor({ state: 'visible' })
      const readRunning = async () => {
        const ids = (await ctx.rpc.call('mobile.runningSessions', {}))?.sessionIds
        ctx.assert(Array.isArray(ids) && ids.every(id => typeof id === 'string' && id), '宿主未返回有效的运行会话列表')
        return new Set(ids)
      }
      // 发现夹具后其他用例可能已结束任务。读取页面前后各取一次快照，允许页面轮询追上变化。
      const deadline = Date.now() + 10000
      let detail
      do {
        const before = await readRunning()
        const { live, waiting, error } = await page.evaluate(() => {
          const rows = state => Array.from(document.querySelectorAll(`.tasks-group[data-state="${state}"] .tasks-row`), el => el.dataset.sessionId)
          // The clear-history hint and empty state also use .settings-note.
          const error = Array.from(document.querySelectorAll('.tasks-page-body .settings-note'))
            .some(el => el.textContent.trim().startsWith('读取任务失败'))
          return { live: rows('live'), waiting: rows('waiting'), error }
        })
        const current = await readRunning()
        const stable = before.size === current.size && [...before].every(id => current.has(id))
        const cards = [...live, ...waiting.filter(id => current.has(id))]
        detail = `屏幕 ${cards.length} / 宿主 ${current.size}，快照稳定 ${stable}，读取异常 ${error}`
        if (stable && !error && cards.length === current.size && new Set(cards).size === cards.length &&
            cards.every(id => current.has(id))) return detail
        await page.waitForTimeout(500)
      } while (Date.now() < deadline)
      throw new Error(`任务页运行会话不一致：${detail}`)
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
