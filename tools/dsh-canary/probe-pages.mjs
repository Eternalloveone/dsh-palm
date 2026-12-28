/** Walk the synthetic 140-turn conversation in a single mobile page. */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser } from '../lib/mobile-browser.mjs'
import { withFixture } from './local-fixture.mjs'

function observeRows() {
  const stats = window.__paging = { turns: new Set(), peak: 0, duplicates: 0 }
  new MutationObserver(() => {
    const nodes = [...document.querySelectorAll('.chat-scroll [data-message-id]')]
    const ids = nodes.map(node => node.dataset.messageId)
    for (const node of nodes) {
      const match = node.textContent.match(/检查第 (\d+) 组的会话记录/)
      if (match) stats.turns.add(Number(match[1]))
    }
    stats.peak = Math.max(stats.peak, ids.length)
    stats.duplicates = Math.max(stats.duplicates, ids.length - new Set(ids).size)
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-message-id'] })
}

function state(anchor) {
  const box = document.querySelector('.chat-scroll')
  const rows = [...box.querySelectorAll('[data-message-id]')]
  const visible = rows.filter(el => {
    const rect = el.getBoundingClientRect()
    return rect.height > 0 && rect.top < 420 && rect.bottom > 140
  })
  const item = anchor ? rows.find(el => el.dataset.messageId === anchor) : visible.at(-1)
  const turns = [...box.textContent.matchAll(/检查第 (\d+) 组的会话记录/g)].map(m => Number(m[1]))
  const { turns: seen, peak, duplicates } = window.__paging
  return {
    anchor: item?.dataset.messageId, top: item?.getBoundingClientRect().top, visible: visible.length,
    first: Math.min(...turns), last: Math.max(...turns), peak, duplicates,
    visited: Array.from({ length: 140 }, (_, i) => i + 1).filter(i => seen.has(i)).length,
    gap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
  }
}

const [dir, ...extra] = process.argv.slice(2)
assert.ok(dir && !extra.length, 'probe-pages.mjs <fixture>')
await withFixture(dir, async (_, { base, deviceId, fixture, canary }) => {
  const { sessionId, workspaceId } = fixture
  Object.assign(process.env, { PALM_BASE: base, PALM_PAIR: deviceId, PALM_WORKSPACE: workspaceId, PALM_SESSION: sessionId })
  const { userScroll } = await import('../mobile-verify/lib/harness.mjs')
  const browser = await launchBrowser()
  try {
    const context = await browser.newContext({
      isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 1,
    })
    await context.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const report = { sdk: fixture.sdk, maxShift: 0, anchors: [], errors: 0, prompts: 0, loads: 0, empty: 0 }
    page.on('pageerror', () => report.errors++)
    page.on('load', () => report.loads++)
    page.on('request', r => { if (r.url().includes('/m/api/session.prompt')) report.prompts++ })
    await page.addInitScript(observeRows)
    const url = new URL('/m/', base)
    url.search = new URLSearchParams({ workspace: workspaceId, session: sessionId })
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => document.querySelector('.chat-scroll')?.textContent.includes('检查第 140 组'))
    await page.waitForTimeout(1300)
    const older = page.locator('button', { hasText: '加载更早的消息' }).first()
    for (let i = 0; i < 25; i++) {
      await userScroll(page, 300)
      // A fling can continue after touchEnd. Start measuring a stationary reader only once it ends.
      await page.evaluate(() => { window.__stationary = undefined })
      await page.waitForFunction(() => {
        const y = document.querySelector('.chat-scroll')?.scrollTop
        if (!Number.isFinite(y)) return false
        const now = performance.now()
        if (window.__stationary?.y !== y) window.__stationary = { y, since: now }
        return now - window.__stationary.since >= 160
      }, null, { timeout: 6000 })
      const before = await page.evaluate(state)
      if (before.first === 1) break
      assert.ok(before.anchor && Number.isFinite(before.first), 'No readable row before prepend')
      assert.ok(await older.isEnabled(), 'Expected earlier history')
      // Preserve the viewport. A locator click would first scroll the button into view.
      await older.evaluate(button => button.click())
      await page.waitForTimeout(950)
      const after = await page.evaluate(state, before.anchor)
      if (!after.visible) report.empty++
      assert.ok(after.anchor && after.first > 0 && after.first < before.first, 'Lost anchor or no earlier history')
      const delta = Math.round(Math.abs(after.top - before.top))
      report.anchors.push({ from: before.first, to: after.first, delta, visited: after.visited })
      report.maxShift = Math.max(report.maxShift, delta)
      if (after.first === 1) break
    }
    await page.locator('[aria-label*="回到最新"], .chat-jump-latest, button:has-text("最新")').first().click()
    await page.waitForTimeout(1350)
    const { peak, duplicates, visited, last, gap } = await page.evaluate(state)
    Object.assign(report, { maxRows: peak, duplicates, visited, last, gap })
    writeFileSync(join(canary, 'walk-stable.json'), JSON.stringify(report, null, 2) + '\n')
    assert.equal(visited, 140)
    assert.equal(last, 140)
    assert.ok(Math.abs(gap) <= 2 && peak >= 96 && peak <= 97)
    assert.ok(report.anchors.at(-1)?.to === 1 && report.maxShift <= 24)
    assert.equal(report.loads, 1)
    assert.equal(report.empty + duplicates + report.errors + report.prompts, 0)
    console.log('PASS', report.anchors.length, 'pages, max shift', report.maxShift, 'px, visited', visited, 'peak', peak)
  } finally {
    await browser.close()
  }
})
