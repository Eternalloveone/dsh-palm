/**
 * 验收运行上下文：管浏览器、管页面、管断言与证据。
 *
 * 每个用例拿一个**全新 page**（同一个 context，cookie 复用），用例之间不共享 DOM
 * 状态 —— 否则「上一条用例把设置页切成浅色」会让下一条莫名其妙失败。
 */
import { mkdirSync } from 'node:fs'
import { VIEWPORT, WAIT, pathFor } from './config.mjs'
import { launchBrowser } from '../../lib/mobile-browser.mjs'

/** 断言失败：带上「看到的」和「期望的」，报告里能直接定位。 */
export class Failed extends Error {
  constructor(detail) {
    super(detail)
    this.name = 'Failed'
  }
}

/** 用例被跳过（环境不具备，例如当时没有在跑的会话）。 */
export class Skipped extends Error {
  constructor(reason) {
    super(reason)
    this.name = 'Skipped'
  }
}

export async function createHarness({ base, pair, fixtures, headed, shotDir }) {
  const browser = await launchBrowser(headed)
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
  })
  await context.addCookies([{ name: 'dsh_pair', value: pair, url: base }])
  mkdirSync(shotDir, { recursive: true })

  let caseId = 'case'
  const openPage = async (surface = 'chat') => {
    const page = await context.newPage()
    const errors = []
    const badResponses = []
    page.on('pageerror', error => errors.push(String(error).slice(0, 160)))
    page.on('console', message => {
      if (message.type() !== 'error') return
      const text = message.text()
      // favicon / 资源 404 是宿主的静态目录问题，不算界面缺陷，单独记。
      errors.push(text.slice(0, 160))
    })
    page.on('response', response => {
      if (response.status() >= 400) badResponses.push(`${response.status()} ${response.url()}`)
    })
    await page.goto(`${base}${pathFor(surface, fixtures)}`, { waitUntil: 'domcontentloaded' })
    return { page, errors, badResponses }
  }

  const shot = async page => {
    const file = `${shotDir}\\${caseId.replace(/[^\w.-]+/g, '_')}.png`
    await page.screenshot({ path: file }).catch(() => {})
    return file
  }

  const ctx = {
    base,
    fixtures,
    WAIT,
    /** 断言：不满足就抛 Failed，报告里带 detail。 */
    assert(condition, detail) {
      if (!condition) throw new Failed(detail)
    },
    /** 数值断言，失败时打印实际值。 */
    atMost(value, limit, what) {
      if (typeof value !== 'number' || Number.isNaN(value)) throw new Failed(`${what}：量不到（${value}）`)
      if (value > limit) throw new Failed(`${what}：${value} > ${limit}`)
    },
    atLeast(value, limit, what) {
      if (typeof value !== 'number' || Number.isNaN(value)) throw new Failed(`${what}：量不到（${value}）`)
      if (value < limit) throw new Failed(`${what}：${value} < ${limit}`)
    },
    equals(actual, expected, what) {
      if (actual !== expected) throw new Failed(`${what}：${String(actual)} ≠ ${String(expected)}`)
    },
    skip(reason) {
      throw new Skipped(reason)
    },
    openPage,
    shot,
    /** 等会话列表真的出现行（首屏可能是空的加载态）。 */
    async waitForChatRows(page, minimum = 5) {
      await page
        .waitForFunction(count => document.querySelectorAll('[data-message-id]').length > count, minimum, {
          timeout: WAIT.chatRows,
        })
        .catch(() => {})
      await page.waitForTimeout(WAIT.settle)
    },
    setCase(id) {
      caseId = id
    },
    async close() {
      await browser.close()
    },
  }
  return ctx
}

/** 页面侧测量：聊天页的统一指标（一条用例一个 go）。 */
export const chatMetrics = page =>
  page.evaluate(() => {
    const scroller = document.querySelector('.chat-scroll')
    const heads = [...document.querySelectorAll('.chat-proc-head')]
    const strip = document.querySelector('.chat-status-strip')
    const tiny = []
    for (const el of document.querySelectorAll('button,[role="button"],[role="switch"],a')) {
      // 正文里的行内链接（回答中引用的 issue/PR 链接）天然只有一行高 —— 它是文字，
      // 不是控件，没法也不能放大；把它算成「过小控件」只会制造假失败
      // （2026-10-30 实测：一条回复里的 `PR #8 · issue…` 链接被报 201x17）。
      if (el.tagName === 'A' && el.closest('.chat-md-body, .chat-msg-text, .chat-msg-plain') !== null) continue
      // 与 touch-targets-40 同口径：`::after` 扩出来的命中区也算可点面积
      // （.chat-meta-chip 视觉 24 高但上下各补 10，`.palm-delivery-more` / `.chat-meta-ctx`
      //   同理）。只看视觉框会把「故意画小、命中区够大」的胶囊误报成过小控件。
      const after = getComputedStyle(el, '::after')
      const padded = after !== null && after.content !== 'none' && after.content !== '' && (after.inset ?? '') !== '' && after.inset !== 'auto'
      if (padded) continue
      const rect = el.getBoundingClientRect()
      if (rect.height > 0 && (rect.height < 30 || rect.width < 30)) {
        tiny.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 12)}`)
      }
    }
    const ids = [...document.querySelectorAll('[data-message-id]')].map(row => row.getAttribute('data-message-id'))
    return {
      gapToBottom: scroller === null ? null : Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
      scrollTop: scroller === null ? null : Math.round(scroller.scrollTop),
      scrollHeight: scroller === null ? null : Math.round(scroller.scrollHeight),
      clientHeight: scroller === null ? null : Math.round(scroller.clientHeight),
      rows: ids.length,
      duplicateIds: ids.length - new Set(ids).size,
      cards: heads.length,
      liveCards: heads.filter(head => /深度求索中/.test(head.textContent ?? '')).length,
      strip: strip === null ? null : (strip.textContent ?? '').replace(/\s+/g, ' ').trim(),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      tiny: tiny.slice(0, 6),
    }
  })

/**
 * 模拟读者自己滚动。
 *
 * 生产代码用「最近有没有输入意图」区分读者手势和程序化回声（浏览器滚动锚定会在我们
 * 钉底之后补发一次 scroll 事件）。所以自动化里**必须**先派发触摸/滚轮，否则会被正确地
 * 当成回声，测出来的行为与真机不符。
 */
/**
 * 多步拖动（真手势）：手指按住、分 N 步移动、再抬手。
 *
 * 与 {@link userScroll} 的区别很重要：`userScroll` 是在按住期间直接写 `scrollTop`，
 * 一轮正在流式输出时会被「跟随到底」重新钉回去（实测写多少次都不动）。分步拖动会按
 * 真实触摸事件累积位移，跟随逻辑据此判定「读者自己滚了」，才真的停得住。
 *
 * @param deltaY - 正数=手指下移（内容往下走、视口往上翻），负数=手指上移。
 */
export async function dragContent(page, deltaY, steps = 8) {
  const box = await page.evaluate(() => {
    const el = document.querySelector('.chat-scroll')
    if (el === null) return null
    const rect = el.getBoundingClientRect()
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
  })
  if (box === null) return
  const cdp = await page.context().newCDPSession(page)
  const startY = Math.min(box.y + 160, box.y + 240)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: startY, id: 1, radiusX: 4, radiusY: 4, force: 1 }] })
  for (let step = 1; step <= steps; step += 1) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: box.x, y: startY + Math.round((deltaY * step) / steps), id: 1, radiusX: 4, radiusY: 4, force: 1 }],
    })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(320)
}

/** 打开会话抽屉（2026-11-08 起首页入口在聊天页左上角的 ☰）。 */
export async function openDrawer(page) {
  await page.locator('[aria-label="会话抽屉"]').first().click()
  await page.waitForSelector('.palm-drawer', { timeout: 4000 }).catch(() => {})
  await page.waitForTimeout(500)
}

/** 打开设置页：抽屉 → 「设置」（入口在抽屉底部工具栏，不是列表页上的独立按钮）。 */
export async function openSettings(page) {
  await openDrawer(page)
  await page.locator('.palm-drawer-tool', { hasText: '设置' }).first().click()
  await page.waitForTimeout(1800)
}

/** 打开任务页：抽屉 → 「任务」。 */
export async function openTasks(page) {
  await openDrawer(page)
  await page.locator('.palm-drawer-tool', { hasText: '任务' }).first().click()
  await page.waitForTimeout(1400)
}

/** 长按一条可见的消息正文（真手势）：给复制/菜单/toast 类用例共用。 */
export async function longPressVisibleMessage(page) {
  let spot = null
  for (let attempt = 0; attempt < 10 && spot === null; attempt += 1) {
    spot = await page.evaluate(() => {
      // 只点消息正文与可见区域的交集。固定点在 top + 60 会落到短消息的下一行，
      // 也可能命中悬浮层或链接，导致复制和菜单用例随机选错目标。
      const bodies = [...document.querySelectorAll('.chat-msg .chat-md-body')]
        .filter(el => el.closest('.chat-proc') === null)
      for (const body of bodies.reverse()) {
        const rect = body.getBoundingClientRect()
        const top = Math.max(140, rect.top)
        const bottom = Math.min(window.innerHeight - 160, rect.bottom)
        const left = Math.max(0, rect.left)
        const right = Math.min(window.innerWidth, rect.right)
        if (bottom - top < 12 || right - left < 60) continue
        for (const y of [Math.round((top + bottom) / 2), Math.round(top + 6)]) {
          for (const x of [Math.round(left + 24), Math.round((left + right) / 2)]) {
            const hit = document.elementFromPoint(x, y)
            if (!hit || !body.contains(hit) || hit.closest('a,button,input,textarea,[role="button"]')) continue
            return { x, y }
          }
        }
      }
      return null
    })
    if (spot === null) await dragContent(page, 340)
  }
  if (spot === null) return false
  const session = await page.context().newCDPSession(page)
  try {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: spot.x, y: spot.y, id: 1, radiusX: 2, radiusY: 2, force: 1 }],
    })
    await page.waitForTimeout(800)
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await page.waitForTimeout(700)
    return true
  } finally {
    await session.detach()
  }
}

/**
 * 长按消息 → 「复制」制造一条 toast（只读：不写任何状态）。
 * 返回 toast 的矩形与文本；没弹出来返回 null。
 */
export async function toastViaCopy(page) {
  const opened = await longPressVisibleMessage(page)
  if (!opened) return null
  const copy = page.getByRole('menuitem', { name: /^复制$/ }).first()
  if ((await copy.count()) === 0) {
    await page.keyboard.press('Escape')
    return null
  }
  await copy.click()
  // 等异步剪贴板完成，出现后再等位移动画，避免把未出现和几何位置混为一谈。
  await page.locator('.toast').first().waitFor({ state: 'visible', timeout: 2000 })
  await page.waitForTimeout(300)
  return await page.evaluate(() => {
    const element = document.querySelector('.toast')
    if (element === null) return null
    const rect = element.getBoundingClientRect()
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      text: (element.textContent ?? '').slice(0, 40),
    }
  })
}

/** 长按抽屉里的第一行会话（打开会话动作面板：置顶/重命名/删除）。 */
export async function longPressDrawerRow(page) {
  const box = await page.evaluate(() => {
    const row = document.querySelector('.palm-drawer-row')
    if (row === null) return null
    const rect = row.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })
  if (box === null) return false
  // 抽屉行听的是 React 的 onPointerDown/Up（use/long-press.ts，500ms）；用 CDP 的
  // 触摸事件在这套 harness 里不一定落到 pointerdown 上，改走鼠标指针（同样产生 pointer 事件）。
  await page.mouse.move(box.x, box.y)
  await page.mouse.down()
  await page.waitForTimeout(800)
  await page.mouse.up()
  await page.waitForTimeout(500)
  return true
}

export async function userScroll(page, targetTop) {
  const box = await page.evaluate(() => {
    const el = document.querySelector('.chat-scroll')
    if (el === null) return null
    const rect = el.getBoundingClientRect()
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
  })
  if (box === null) return
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.y, id: 1, radiusX: 2, radiusY: 2, force: 1 }] })
  // 拖动一段距离，再落到目标位置：既有输入意图，也有真实位移
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x, y: box.y - 60, id: 1, radiusX: 2, radiusY: 2, force: 1 }] })
  await page.evaluate(top => {
    const el = document.querySelector('.chat-scroll')
    if (el !== null) el.scrollTop = top
  }, targetTop)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(120)
}
