/** Synthetic 0.4 fixture only. Stage one tiny file, intercept prompts and goal writes. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { launchBrowser, pw } from '../lib/mobile-browser.mjs'
import { withFixture } from './local-fixture.mjs'

const [, , dir, output] = process.argv
assert(dir && output, 'probe-chat-integrity.mjs <fixture> <output-directory>')
mkdirSync(output, { recursive: true })
await withFixture(dir, async (call, { base, fixture, deviceId }) => {
  assert.equal(fixture.sdk, '0.4.0-rc.1')
  for (const engine of ['chromium', 'webkit']) {
    const browser = engine === 'webkit' ? await pw.webkit.launch() : await launchBrowser()
    try {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce',
      })
      await ctx.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
      const page = await ctx.newPage()
      page.setDefaultTimeout(12000)
      const writes = [], prompts = [], errors = []
      page.on('pageerror', err => errors.push(err.message))
      const shot = name => page.screenshot({ path: join(output, engine + '-' + name + '.png') })
      const button = name => page.getByRole('button', { name, exact: true })
      const open = async session => {
        await page.goto(base + '/m/?' + new URLSearchParams({ session, workspace: fixture.workspaceId }), { waitUntil: 'domcontentloaded' })
        await page.locator('textarea.chat-input').waitFor()
      }
      await ctx.route(/^https?:/, async route => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.origin !== base) return route.abort()
        const method = url.pathname.split('/').pop()
        if (/^mobile\.(goal|readChat|sessionState)$/.test(method)) {
          const response = await route.fetch({ maxRedirects: 0 })
          const json = await response.json()
          const value = json.result?.value
          if (value) {
            value.goal = { current: { id: 'fixture', objective: '回归验证', revision: 1, phase: 'active' } }
            value.activation = 'armed'
          }
          return route.fulfill({ response, json })
        }
        if (/^(session\.(prompt|command|create|archive|updateQueue|resumeQueue|cancel)|mobile\.(goalAction|commandExec|respond|resumeQueue)|settings\.mutate)$/.test(method)) {
          writes.push(method)
          const { rpcId, payload } = request.postDataJSON()
          if (method === 'session.prompt') prompts.push(payload)
          const result = method === 'session.prompt'
            ? { ok: true, value: { accepted: prompts.length === 2 } }
            : { ok: false, error: { code: 'goal-action-failed', message: 'test conflict' } }
          return route.fulfill({ json: { type: 'server-response', rpcId, result } })
        }
        return route.continue()
      })

      // Start before any command directory request can warm this agent.
      await open(fixture.sessionId)
      await button('添加内容').first().click()
      const uploaded = page.waitForResponse(res => res.url().endsWith('/mobile.uploadAttachment'))
      await page.locator('input[aria-label="选择文件"]').setInputFiles({
        name: 'qa.txt', mimeType: 'text/plain', buffer: Buffer.from('test'),
      })
      assert.ok((await (await uploaded).json()).result.value?.receiptId)
      await page.locator('.chat-file-bar').getByText('4 B', { exact: true }).waitFor()
      await button('暂停目标').click()
      await page.getByText(/目标操作未确认/).first().waitFor()
      assert.deepEqual(writes, ['mobile.goalAction'])
      console.log('PASS', engine, 'upload / one goal action')

      await button('搜索当前会话').click()
      const search = page.getByRole('searchbox', { name: '搜索本会话' })
      const query = '检查第 1 组的会话记录'
      const indexed = await call('mobile.search', { sessionId: fixture.sessionId, query })
      assert.equal(indexed.matchedTotal, 1)
      await search.fill(query)
      await page.locator('.chat-search-count', { hasText: /^1\/1$/ }).waitFor()
      await page.waitForFunction(text => [...document.querySelectorAll('.chat-search-mark')].some(mark => {
        const rect = mark.getBoundingClientRect()
        return mark.textContent === text && rect.top > 0 && rect.bottom < innerHeight
      }), query)
      await shot('first')
      await search.fill('检查第 99999 组')
      await page.locator('.chat-search-count', { hasText: '无命中' }).waitFor()
      assert.equal(await page.locator('.chat-search-mark').count(), 0)
      await shot('absent')
      console.log('PASS', engine, 'first history row / no false matches')
      await button('关闭搜索').click()
      const fill = button('加载中间消息')
      // The row window can move back to the tail when the search keyboard closes.
      // Revisit its head before checking whether a gap is still present.
      const seekFirst = async () => {
        await page.waitForFunction(() => {
          const scroll = document.querySelector('.chat-scroll')
          scroll.scrollTop = 0
          return scroll.querySelector('.chat-msg-text')?.textContent.includes('检查第 1 组')
        })
      }
      await seekFirst()
      await fill.waitFor()
      // Let the temporary search anchor expire before testing manual gap fills.
      await page.waitForTimeout(2100)
      await seekFirst()
      for (let i = 0; i < 8 && await fill.count(); i++) {
        const previous = await fill.evaluate(el => el.nextElementSibling?.getAttribute('data-mid'))
        await fill.click()
        await page.waitForFunction(id => {
          const button = [...document.querySelectorAll('.chat-load-older')].find(node => node.textContent === '加载中间消息')
          return !button || button.nextElementSibling?.getAttribute('data-mid') !== id
        }, previous)
        await page.waitForTimeout(500)
        assert.ok(await page.locator('.chat-scroll').evaluate(el => el.scrollTop < 100 &&
          el.querySelector('.chat-msg-text')?.textContent.includes('检查第 1 组')), 'gap fill lost the reading position')
        console.log(engine, 'gap fill', i + 1, await page.locator('.chat-msg-text').nth(1).innerText())
      }
      assert.equal(await fill.count(), 0)
      await page.getByText('检查第 2 组的会话记录与重启后的同步结果。', { exact: true }).waitFor()
      await button('搜索当前会话').click()
      await search.fill('检查第 55 组的会话记录')
      await page.locator('.chat-search-mark', { hasText: '检查第 55 组的会话记录' }).first().waitFor()
      console.log('PASS', engine, 'gap filled / middle history row')

      await open(fixture.shortId)
      const msg = page.getByText('检查第 6 组的会话记录与重启后的同步结果。', { exact: true }).last()
      await msg.dispatchEvent('contextmenu', { clientX: 185, clientY: 310, bubbles: true, cancelable: true })
      await page.getByRole('menuitem', { name: '编辑并重新发送' }).click()
      const dialog = page.getByRole('dialog', { name: '编辑并重新发送' })
      const editor = dialog.getByRole('textbox')
      const submit = dialog.getByRole('button', { name: '发送' })
      const revision = '第一行\n    第二行'
      await editor.fill(revision)
      await editor.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true })
      assert.equal(await editor.inputValue(), revision)
      assert.equal(prompts.length, 0)
      await submit.click()
      await page.getByText(/修改已保留/).first().waitFor()
      assert.equal(await editor.inputValue(), revision)
      await shot('retry')
      await submit.click()
      await dialog.waitFor({ state: 'hidden' })
      assert.deepEqual(writes, ['mobile.goalAction', 'session.prompt', 'session.prompt'])
      assert.ok(prompts[0].requestId && prompts[0].content[0].text.endsWith(revision))
      assert.deepEqual(prompts[0], prompts[1])
      assert.deepEqual(errors, [])
      console.log('PASS', engine, 'multiline / IME / missing receipt / same-id retry')
    } finally {
      await browser.close()
    }
  }
})
