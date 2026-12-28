/** One page, two synthetic histories, two unsent drafts. Sample during tail expansion. */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser } from '../lib/mobile-browser.mjs'
import { withFixture } from './local-fixture.mjs'

const [dir, count = '60', ...extra] = process.argv.slice(2)
const iterations = Number(count)
assert.ok(dir && !extra.length && Number.isInteger(iterations) && iterations > 0
  && iterations <= 1000 && iterations % 2 === 0, 'probe-switch.mjs <fixture> [even number from 2 to 1000]')

await withFixture(dir, async (_, { base, deviceId, fixture, canary }) => {
  const { sessionId, shortId, workspaceId } = fixture
  const browser = await launchBrowser()
  try {
    const context = await browser.newContext({
      isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 1,
    })
    await context.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
    const page = await context.newPage()
    page.setDefaultTimeout(12_000)
    const report = {
      sdk: fixture.sdk, switches: 0, wrongSession: 0, wrongDraft: 0, gaps: 0, maxGap: 0,
      duplicates: 0, peakRows: 0, errors: 0, prompts: 0, loads: 0, samples: [],
    }
    page.on('pageerror', () => report.errors++)
    page.on('load', () => report.loads++)
    page.on('request', r => { if (r.url().includes('/m/api/session.prompt')) report.prompts++ })
    const cdp = await context.newCDPSession(page)
    await page.addInitScript(() => {
      const stats = window.__switchProbe = { peak: 0, duplicates: 0 }
      new MutationObserver(() => {
        const ids = [...document.querySelectorAll('.chat-scroll [data-message-id]')].map(el => el.dataset.messageId)
        stats.peak = Math.max(stats.peak, ids.length)
        stats.duplicates = Math.max(stats.duplicates, ids.length - new Set(ids).size)
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-message-id'] })
    })
    const url = new URL('/m/', base)
    url.search = new URLSearchParams({ workspace: workspaceId, session: sessionId })
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    const draft = page.locator('textarea.chat-input')
    const drawer = page.getByRole('button', { name: '会话抽屉' }).first()
    for (let step = 0; step <= iterations; step++) {
      const short = step % 2 === 1
      const target = short ? shortId : sessionId
      const text = short ? '检查第 6 组' : '检查第 140 组'
      if (step) {
        await drawer.click()
        const selector = await page.evaluate(id =>
          '.palm-drawer-rows li[data-session-id="' + CSS.escape(id) + '"] .palm-drawer-row', target)
        await page.locator(selector).click()
      }
      await page.waitForFunction(({ target, text }) =>
        JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}').sessionId === target
        && !document.querySelector('.palm-drawer') && document.querySelector('.chat-scroll')?.textContent.includes(text),
      { target, text })
      await draft.waitFor()
      const marker = short ? '短草稿 QA-6' : '长草稿 QA-140'
      if (step < 2) await draft.fill(marker)
      // Four 120 ms expansions. Waiting for a stable bottom would hide a one-frame jump.
      await page.waitForTimeout(step === 0 ? 1300 : 475)
      const state = await page.evaluate(({ text, short }) => {
        const box = document.querySelector('.chat-scroll')
        const body = box.textContent
        return {
          ...window.__switchProbe, rows: box.querySelectorAll('[data-message-id]').length,
          wrong: !body.includes(text) || (short && body.includes('检查第 140 组')),
          gap: Math.max(0, Math.round(box.scrollHeight - box.scrollTop - box.clientHeight)),
        }
      }, { text, short })
      if (state.wrong) report.wrongSession++
      if (await draft.inputValue() !== marker) report.wrongDraft++
      if (state.gap > 2) report.gaps++
      report.maxGap = Math.max(report.maxGap, state.gap)
      report.duplicates = Math.max(report.duplicates, state.duplicates)
      report.peakRows = Math.max(report.peakRows, state.peak)
      report.switches = step
      if (step % 10 !== 0 && step !== 2 && step !== iterations) continue
      await page.waitForTimeout(650)
      await cdp.send('HeapProfiler.collectGarbage')
      const { usedSize } = await cdp.send('Runtime.getHeapUsage')
      const { nodes, documents, jsEventListeners } = await cdp.send('Memory.getDOMCounters')
      const attached = await page.evaluate(() => document.getElementsByTagName('*').length)
      report.samples.push({
        step, rows: state.rows, heapMiB: Math.round(usedSize / 104857.6) / 10, nodes, attached,
        documents, listeners: jsEventListeners,
      })
      if (iterations > 200 && step && step % 100 === 0) console.log('Switch sample', JSON.stringify(report.samples.at(-1)))
    }
    writeFileSync(join(canary, 'switch-soak.json'), JSON.stringify(report, null, 2) + '\n')
    const { samples, ...summary } = report
    console.log(JSON.stringify(summary))
    assert.equal(report.errors + report.prompts + report.wrongSession + report.wrongDraft + report.duplicates + report.gaps, 0)
    assert.equal(report.loads, 1)
    // The synthetic long history includes one delivery card in addition to the 96-row window.
    assert.ok(report.peakRows <= 97)
  } finally {
    await browser.close()
  }
})
