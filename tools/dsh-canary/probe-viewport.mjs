/** Supplement the normal budget with throttled Chrome and a separate WebKit run. */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withFixture } from './local-fixture.mjs'

export const viewportSteps = [
  ['portrait', 390, 844],
  ['short-height', 390, 492],
  ['landscape', 844, 390],
  ['narrow', 320, 568],
  ['resized', 390, 844],
  ['switch-short', 390, 844],
  ['return-long', 390, 844],
  ['return-short', 390, 844],
  ['before-reload', 390, 844],
  ['reload', 390, 844],
]

export function verifyViewport(result) {
  assert.equal(result.loads, 2, 'Expected one document and one explicit reload')
  for (const field of ['errors', 'prompts', 'external']) assert.equal(result[field], 0, field)
  assert.ok(Number.isFinite(result.coldMs) && result.coldMs > 0, 'No first visible message')
  assert.equal(result.rows.length, viewportSteps.length)
  for (const [index, row] of result.rows.entries()) {
    const [label, w, h] = viewportSteps[index]
    assert.deepEqual([row.label, row.w, row.h], [label, w, h])
    assert.ok(row.scrollW >= w && row.scrollW <= w + 1 && row.inputVisible, label + ' viewport')
    assert.ok(Number.isInteger(row.rows) && row.rows > 0 && row.rows <= 97, label + ' rows')
    assert.ok(row.gap >= 0 && row.gap <= 2, label + ' bottom')
    assert.equal(row.repeated, 0, label + ' duplicate')
    assert.equal(row.wrongSession, false, label + ' session')
    assert.equal(row.draftMatches, true, label + ' draft')
  }
}

async function exercise(page, base, fixture, result) {
  const { sessionId: long, shortId: short, workspaceId } = fixture
  const url = new URL('/m/', base)
  url.search = new URLSearchParams({ workspace: workspaceId, session: long })
  const draft = page.locator('textarea.chat-input')
  const drawer = page.getByRole('button', { name: '会话抽屉' }).first()
  const markers = ['本机检查 · 长草稿', '本机检查 · 短草稿']
  const start = Date.now()
  const target = index => index === 0 ? long : short
  const changeSession = async index => {
    await drawer.tap()
    const selector = await page.evaluate(id =>
      '.palm-drawer-rows li[data-session-id="' + CSS.escape(id) + '"] .palm-drawer-row', target(index))
    await page.locator(selector).tap()
  }
  await page.goto(url.href, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => [...document.querySelectorAll('.chat-scroll [data-message-id]')].some(el => {
    const rect = el.getBoundingClientRect()
    const box = el.closest('.chat-scroll').getBoundingClientRect()
    return rect.height > 0 && rect.bottom > Math.max(0, box.top) && rect.top < Math.min(innerHeight, box.bottom)
  }))
  result.coldMs = Date.now() - start
  for (const [label, width, height] of viewportSteps) {
    const index = label === 'switch-short' || label === 'return-short' ? 1 : 0
    if (['switch-short', 'return-long', 'return-short', 'before-reload'].includes(label)) {
      await changeSession(index)
    } else if (label === 'reload') {
      await page.reload({ waitUntil: 'domcontentloaded' })
    } else if (label !== 'portrait') {
      await page.setViewportSize({ width, height })
    }
    await page.waitForFunction(({ id, text }) =>
      JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}').sessionId === id
      && !document.querySelector('.palm-drawer') && document.querySelector('.chat-scroll')?.textContent.includes(text),
    { id: target(index), text: index ? '检查第 6 组' : '检查第 140 组' })
    await draft.waitFor()
    // Fixed observation time after the text appears. Do not wait for a passing bottom or draft.
    await page.waitForTimeout(1800)
    const first = label === 'portrait' || label === 'switch-short'
    const row = await page.evaluate(({ label, id, marker, isShort }) => {
      const box = document.querySelector('.chat-scroll')
      const input = document.querySelector('textarea.chat-input')
      const rect = input.getBoundingClientRect()
      const ids = [...box.querySelectorAll('[data-message-id]')].map(el => el.dataset.messageId)
      const visibleH = window.visualViewport?.height ?? innerHeight
      const top = window.visualViewport?.offsetTop ?? 0
      return {
        label, w: innerWidth, h: innerHeight, scrollW: document.documentElement.scrollWidth,
        inputVisible: rect.top >= top - 1 && rect.bottom <= visibleH + top + 1
          && rect.left >= -1 && rect.right <= innerWidth + 1 && rect.height >= 10,
        rows: ids.length, repeated: ids.length - new Set(ids).size,
        wrongSession: JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}').sessionId !== id
          || !box.textContent.includes(isShort ? '检查第 6 组' : '检查第 140 组')
          || (isShort && box.textContent.includes('检查第 140 组')),
        draftMatches: input.value === marker,
        gap: Math.round(Math.abs(box.scrollHeight - box.scrollTop - box.clientHeight)),
      }
    }, { label, id: target(index), marker: first ? '' : markers[index], isShort: index === 1 })
    result.rows.push(row)
    if (first) await draft.fill(markers[index])
  }
}

async function main([dir, mode, ...extra]) {
  assert.ok(dir && !extra.length && ['chromium', 'webkit'].includes(mode),
    'probe-viewport.mjs <fixture> chromium|webkit')
  const { launchBrowser, pw } = await import('../lib/mobile-browser.mjs')
  await withFixture(dir, async (_, { base, deviceId, fixture, canary }) => {
    const chrome = mode === 'chromium'
    const browser = chrome ? await launchBrowser() : await pw.webkit.launch({ headless: true })
    const result = {
      sdk: fixture.sdk, mode, browser: browser.version(), rows: [], coldMs: 0,
      loads: 0, errors: 0, external: 0, prompts: 0, passed: false,
    }
    try {
      const context = await browser.newContext({
        isMobile: true, hasTouch: true, deviceScaleFactor: 2, viewport: { width: 390, height: 844 },
        reducedMotion: 'reduce', colorScheme: chrome ? 'light' : 'dark', serviceWorkers: 'block', locale: 'zh-CN',
      })
      await context.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
      await context.route(/^https?:\/\//, route => {
        const url = new URL(route.request().url())
        if (url.origin !== base) { result.external++; return route.abort() }
        if (url.pathname === '/m/api/session.prompt') { result.prompts++; return route.abort() }
        return route.continue()
      })
      const page = await context.newPage()
      page.setDefaultTimeout(45_000)
      page.on('load', () => result.loads++)
      page.on('pageerror', () => result.errors++)
      if (chrome) {
        const cdp = await context.newCDPSession(page)
        const network = { latency: 125, downloadThroughput: 250000, uploadThroughput: 64000 }
        result.emulation = { cpuSlowdown: 4, ...network }
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: result.emulation.cpuSlowdown })
        await cdp.send('Network.enable')
        await cdp.send('Network.emulateNetworkConditions', { offline: false, ...network })
      }
      await exercise(page, base, fixture, result)
      verifyViewport(result)
      result.passed = true
      console.log('PASS', fixture.sdk, mode, result.rows.length, 'checks, first visible ms', result.coldMs)
    } finally {
      await browser.close()
      writeFileSync(join(canary, 'viewport-' + mode + '.json'), JSON.stringify(result, null, 2) + '\n')
    }
  })
}

if (import.meta.main) await main(process.argv.slice(2))
