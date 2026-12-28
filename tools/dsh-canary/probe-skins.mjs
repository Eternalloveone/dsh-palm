/** Read-only skin/layout checks for the isolated phone fixture. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser } from '../lib/mobile-browser.mjs'
import { withFixture } from './local-fixture.mjs'

const [fixtureDir, output] = process.argv.slice(2)
assert(fixtureDir && output, 'probe-skins.mjs <isolated fixture dir> <report dir>')
mkdirSync(output, { recursive: true })
const report = { screens: [], errors: [], failed: [], external: 0, blockedWrites: 0, switches: 0 }
await withFixture(fixtureDir, async (call, { base, deviceId, fixture }) => {
  report.version = (await call('mobile.diagnostics')).palmVersion
  const b = await launchBrowser()
  try {
    const ctx = await b.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
      locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'no-preference',
    })
    await ctx.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
    await ctx.route(/^https?:\/\//, route => {
      const u = new URL(route.request().url())
      if (u.origin !== base) { report.external++; return route.abort() }
      if (/\/m\/api\/(session\.(prompt|command|create|archive|updateQueue)|mobile\.(respond|commandExec|goalAction|resumeQueue)|settings\.mutate)$/.test(u.pathname)) {
        report.blockedWrites++
        return route.abort()
      }
      return route.continue()
    })
    const page = await ctx.newPage()
    page.setDefaultTimeout(18000)
    page.on('pageerror', e => report.errors.push(e.message.slice(0, 120)))
    const url = base + '/m/?' + new URLSearchParams({ workspace: fixture.workspaceId, session: fixture.shortId })
    const wait = selector => page.locator(selector).first().waitFor()
    const tap = async selector => { await page.locator(selector).first().click(); await page.waitForTimeout(360) }
    const shot = name => page.screenshot({ path: join(output, name + '.png') })
    const open = async () => {
      await page.goto(url, { waitUntil: 'domcontentloaded' })
      await wait('.chat-dock textarea')
      await wait('.palm-strip[data-size=main]')
      await page.waitForTimeout(750)
    }
    const drawer = () => tap('[aria-label="会话抽屉"]')
    const settings = async () => { await drawer(); await tap('.palm-drawer-tool:has-text("设置")'); await wait('.settings-home') }
    const skinStore = async () => { await settings(); await tap('.palm-spec-row:has-text("皮肤商店")'); await wait('.skin-card-shot') }
    await open()
    report.bundle = await page.locator('script[src*="/m/mobile.js?v="]').getAttribute('src')
    const original = await page.evaluate(() => document.documentElement.dataset.skin)
    await skinStore()
    const ids = await page.locator('.skin-card-shot').evaluateAll(nodes => nodes.map(n => n.dataset.skin))
    const polarity = {}
    assert.equal(new Set(ids).size, 30)
    const pick = async id => {
      await page.locator('.skin-card-shot[data-skin="' + id + '"]').click()
      assert.equal(await page.locator('html').getAttribute('data-skin'), id)
      polarity[id] = await page.locator('html').getAttribute('data-theme')
      report.switches++
    }
    await shot('library')
    for (const id of ids) await pick(id)
    await tap('.skin-store-foot button:first-child')
    assert.equal(await page.locator('html').getAttribute('data-skin'), original)
    await open()
    await skinStore()
    await pick('blue-fantasy')
    await tap('.skin-store-foot button:last-child')
    await open()
    assert.equal(await page.locator('html').getAttribute('data-skin'), 'blue-fantasy')
    await shot('blue-fantasy')
    console.log('catalog, cancel, apply and reload passed')
    // Apply all palettes to an unchanged DOM. Test the actual switch/persistence above separately.
    const check = async (scene, container) => {
      await wait(container)
      for (const [width, height] of [[320,568],[390,844],[430,932]]) {
        await page.setViewportSize({ width, height })
        await page.waitForTimeout(160)
        const problems = await page.evaluate(({ ids, scene, container, polarity }) => {
          const root = document.documentElement
          const original = root.dataset.skin
          const initialTheme = root.dataset.theme
          const problems = []
          const box = document.querySelector(container)
          const tail = box.querySelector('.palm-strip-whale-loop')
          for (const id of ids) {
            root.dataset.skin = id
            root.dataset.theme = polarity[id]
            const offenders = [root, box, ...box.querySelectorAll('.chat-dock,.chat-inputbar,.chat-meta,.chat > .mobile-header,.palm-drawer-actions,.tasks-row,.tasks-filters,.settings-card,.palm-spec-group,.skin-store-grid')].filter(el => el.scrollWidth > el.clientWidth + 2)
            if (offenders.length) problems.push([id, 'overflow', ...offenders.map(el => el.className || el.nodeName)])
            if (scene === 'chat') {
              if (!tail || getComputedStyle(tail).display === 'none' || !getComputedStyle(tail).maskImage.includes('running-whale.png')) problems.push([id, 'tail'])
              const buttons = ['.chat-attach-btn','.chat-model-button','.chat-mic','.chat-send'].map(s => box.querySelector(s).getBoundingClientRect())
              if (buttons.some((r,i) => r.width < 39 || r.height < 39 || r.right > innerWidth || Math.abs(r.top - buttons[0].top) > 1 || (i && r.left < buttons[i-1].right - 1))) problems.push([id,'tools'])
            }
          }
          root.dataset.skin = original
          root.dataset.theme = initialTheme
          return problems
        }, { ids, scene, container, polarity })
        report.screens.push({ scene, width, skins: ids.length })
        for (const issue of problems) report.failed.push({ width, scene, issue })
      }
      console.log(scene, 'issues so far', report.failed.length)
      await page.setViewportSize({width:390,height:844})
    }
    await check('chat', '.chat')
    await tap('[aria-label="搜索当前会话"]')
    await check('in-session search', '.chat-search')
    await open()
    await tap('.chat-model-button')
    await check('model', '.chat-picker-panel')
    await open()
    await drawer()
    await check('drawer', '.palm-drawer')
    await tap('.palm-drawer-search')
    await page.getByPlaceholder('搜索会话和消息').fill('回归')
    await wait('.search-page .palm-spec-row')
    await check('search', '.search-page')
    await open()
    await drawer()
    await tap('.palm-drawer-tool:has-text("任务")')
    await wait('.tasks-filters')
    await tap('.tasks-filters button:nth-child(2)')
    assert.equal(await page.locator('.tasks-filters button:nth-child(2)').getAttribute('aria-pressed'),'true')
    await tap('.tasks-filters button:first-child')
    await check('tasks','.tasks-page')
    await open()
    await settings()
    await check('settings','.settings-home')
    await tap('.palm-spec-row-text:text-is("通知")')
    await check('notifications','.notify-center')
    await open()
    await skinStore()
    await check('store','.skin-store-grid')
    await open()
    await page.evaluate(async () => {
      const image = await (await fetch('/m/skin-assets/blue-fantasy/blue-islands.jpg')).blob()
      const reader = new FileReader()
      await new Promise((ok, fail) => { reader.onload = ok; reader.onerror = fail; reader.readAsDataURL(image) })
      localStorage.setItem('dsh.palm.wallpaper', JSON.stringify({image: reader.result, mask: 72, blur: 5}))
    })
    await open()
    await skinStore()
    await pick('paper')
    await tap('.skin-store-foot button:last-child')
    await open()
    assert.deepEqual(await page.evaluate(() => {
      const {dataset,style} = document.documentElement
      return [dataset.wall,dataset.skin,style.getPropertyValue('--palm-wall-mask'),style.getPropertyValue('--palm-wall-blur'),getComputedStyle(document.body,'::before').backgroundImage.includes('data:image')]
    }), ['on','paper','72','5',true])
    await shot('wallpaper')
    await page.emulateMedia({reducedMotion:'reduce'})
    await wait('.palm-strip-whale-still')
    assert.equal(await page.locator('.palm-strip-whale-loop').first().isVisible(),false)
    console.log('wallpaper + motion OK',report.screens.length*ids.length,'checks')
    assert.equal(report.errors.length+report.external+report.blockedWrites+report.failed.length,0)
  } finally {
    writeFileSync(join(output,'skin-checks.json'),JSON.stringify(report,null,2))
    await b.close()
  }
})
