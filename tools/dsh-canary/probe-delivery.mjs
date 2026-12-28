/** End-to-end tests on a dedicated 0.3 or 0.4 fixture. No production endpoint option. */
import assert from 'node:assert/strict'
import { launchBrowser } from '../lib/mobile-browser.mjs'
import { withReplies } from './fixture-replies.mjs'
import { exerciseOffline, exerciseQueue, exerciseReconnect, until } from './delivery-browser.mjs'

const [directory, flag] = process.argv.slice(2)
assert.ok(directory && (flag === undefined || flag === '--running') && process.argv.length <= 4,
  'Usage: node tools/dsh-canary/probe-delivery.mjs <prepared fixture> [--running]')

await withReplies(directory, async host => {
  const { call, base, deviceId, qa } = host
  const browser = await launchBrowser()
  try {
    for (const exercise of [exerciseQueue, exerciseOffline, exerciseReconnect]) {
      const { sessionId } = await call('session.create', { workspaceId: qa.workspaceId })
      assert.ok(sessionId && sessionId !== qa.sessionId && sessionId !== qa.shortId)
      const state = () => call('mobile.sessionState', { sessionId, fresh: true, rows: false })
      try {
        await call('session.rename', { sessionId, title: '本地投递验证' })
        const catalog = await call('session.models', { sessionId })
        assert.equal(catalog.current?.provider, 'palm-replies')
        assert.equal(catalog.current?.model, 'synthetic')
        assert.ok(catalog.routable)
        const ctx = await browser.newContext({
          viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
        })
        try {
          await ctx.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
          await ctx.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
          const page = await ctx.newPage()
          page.setDefaultTimeout(12_000)
          await page.goto(base + '/m/?debug=1&workspace=' + qa.workspaceId + '&session=' + sessionId, { waitUntil: 'domcontentloaded' })
          const input = page.locator('.chat-composer textarea').first()
          await input.waitFor()
          const button = name => page.getByRole('button', { name, exact: true })
          const send = async (tag, queue = false) => {
            await input.fill('palm-test-' + tag)
            await button(queue ? '排队发送' : '发送').click()
          }
          await exercise({ ...host, state, ctx, page, input, button, send, sessionId, stress: flag === '--running' })
        } finally {
          await ctx.close()
        }
      } finally {
        if ((await state()).turn?.running) {
          await call('session.cancel', { sessionId })
          await until(async () => !(await state()).turn?.running)
        }
        const res = await call('workspace.archiveSession', { sessionId })
        assert.ok(res.archivedSessionIds.includes(sessionId))
      }
    }
  } finally {
    await browser.close()
  }
})
