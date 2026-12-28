/** Run only on the synthetic 0.4 fixture. Intercept every model prompt before it leaves the browser. */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { withFixture } from './local-fixture.mjs'
import { launchBrowser, pw } from '../lib/mobile-browser.mjs'

const [, , dir, engine = 'chromium'] = process.argv
assert.ok(dir && ['chromium', 'webkit'].includes(engine), 'probe-commands.mjs <fixture> [chromium|webkit]')
await withFixture(dir, async (call, { fixture, base, deviceId }) => {
  assert.equal(fixture.sdk, '0.4.0-rc.1')
  const { shortId: sessionId, workspaceId } = fixture
  const { items } = await call('mobile.commands', { sessionId })
  for (const name of ['plan', 'compact', 'goal', 'permission', 'model', 'file']) {
    assert.ok(items.some(row => row.name === name), 'Missing /' + name)
  }
  const skill = items.find(row => row.kind === 'skill')
  assert.ok(skill && !('path' in skill))
  const skillLine = '/' + skill.name + ' sample'
  const unknown = '/wrong-command sample'
  const query = line => call('mobile.commandExec', { sessionId, line })
  assert.deepEqual(await query(skillLine), { matched: true, skill: true })
  assert.deepEqual(await query(unknown), { matched: false })
  assert.equal((await query('/目标')).kind, 'success')

  const browser = engine === 'webkit' ? await pw.webkit.launch() : await launchBrowser()
  try {
    for (const mode of ['slow', 'retry', 'unknown', 'skill', 'unconfirmed', 'goal', 'model', 'permission', 'file']) {
      const hasSkill = mode === 'skill' || mode === 'unconfirmed'
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce',
      })
      try {
        await ctx.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
        const page = await ctx.newPage()
        page.setDefaultTimeout(10000)
        const errors = [], commands = [], prompts = []
        let requests = 0
        page.on('pageerror', error => errors.push(error.message))
        await ctx.route(/^https?:/, async route => {
          const request = route.request()
          const url = new URL(request.url())
          if (url.origin !== base) return route.abort()
          const method = url.pathname.split('/').pop()
          const answer = result => route.fulfill({ json: {
            type: 'server-response', rpcId: request.postDataJSON().rpcId, result,
          } })
          if (method === 'mobile.commands') {
            requests++
            if (mode === 'retry' && requests === 1) {
              return answer({ ok: false, error: { code: 'commands-unavailable', message: 'retry' } })
            }
            if (mode === 'slow') await delay(1800)
          }
          if (method === 'mobile.commandExec') {
            const payload = request.postDataJSON().payload
            commands.push(payload.line)
            if (payload.sessionId !== sessionId || !['/goal', skillLine, unknown].includes(payload.line)) return route.abort()
          }
          if (method === 'session.prompt') {
            prompts.push(request.postDataJSON().payload)
            return answer({ ok: true, value: mode === 'skill' ? { accepted: true } : {} })
          }
          if (/^(session\.(command|create|archive|updateQueue)|mobile\.(respond|goalAction|resumeQueue)|settings\.mutate)$/.test(method)) {
            errors.push(method)
            return route.abort()
          }
          return route.continue()
        })
        await page.goto(base + '/m/?' + new URLSearchParams({ session: sessionId, workspace: workspaceId }), { waitUntil: 'domcontentloaded' })
        const field = page.locator('textarea.chat-input')
        const menu = page.getByRole('menu', { name: '斜杠命令' })
        const send = () => page.getByRole('button', { name: '发送', exact: true }).click()
        await field.waitFor()
        if (mode === 'slow') {
          await page.getByRole('button', { name: '添加内容' }).first().click()
          await page.getByText('斜杠命令', { exact: true }).first().click()
          await menu.getByText('/plan', { exact: true }).waitFor()
          assert.equal(await menu.getByRole('menuitem').count(), items.length)
          await page.getByRole('searchbox').fill('压缩')
          assert.equal(await menu.locator('.sheet-option-title').first().innerText(), '/compact')
        } else if (mode === 'retry') {
          await field.fill('/')
          await page.getByText(/命令加载失败/).click()
          await menu.getByText('/goal', { exact: true }).waitFor()
        } else if (mode === 'unknown') {
          await field.fill(unknown)
          await send()
          await page.getByText(/当前会话没有这个命令/).first().waitFor()
          assert.equal(await field.inputValue(), unknown)
        } else if (hasSkill) {
          await field.fill(skillLine)
          await page.locator('.chat-command-chip').waitFor()
          await send()
          if (mode === 'unconfirmed') {
            await page.getByText(/没有收到消息受理回执/).first().waitFor()
            assert.equal(await field.inputValue(), 'sample')
            assert.equal(await page.locator('.chat-command-chipText').innerText(), '/' + skill.name)
          } else {
            await page.locator('.chat-command-chip').waitFor({ state: 'hidden' })
          }
          assert.ok(JSON.stringify(prompts[0])?.includes(skillLine))
        } else if (mode === 'goal') {
          await field.fill('/目')
          await menu.getByText('/goal', { exact: true }).click()
          await send()
          await page.locator('.chat-command-chip').waitFor({ state: 'hidden' })
        } else {
          await field.fill('/' + mode)
          await menu.getByText('/' + mode, { exact: true }).click()
          if (mode === 'file') await page.getByText('电脑文件', { exact: true }).first().waitFor()
          else await page.getByRole('menu', { name: mode === 'model' ? '模型' : '权限', exact: true }).waitFor()
          assert.equal(await field.inputValue(), '')
        }
        assert.equal(requests, mode === 'retry' ? 2 : 1)
        assert.deepEqual(commands, hasSkill ? [skillLine] : { goal: ['/goal'], unknown: [unknown] }[mode] ?? [])
        assert.equal(prompts.length, hasSkill ? 1 : 0)
        assert.deepEqual(errors, [])
        console.log('PASS', engine, mode)
      } finally {
        await ctx.close()
      }
    }
  } finally {
    await browser.close()
  }
})
