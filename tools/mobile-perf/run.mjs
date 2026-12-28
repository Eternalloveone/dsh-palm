/**
 * 手机端**性能基线**（首屏 / 滚动帧率 / 输入延迟）。
 *
 * 为什么要有它：现在所有判据都是"有没有、对不对"，没有一个管"顺不顺"。
 * 长会话里滚动卡、输入顿一下，测试全绿但用户能立刻感觉到。
 *
 * 用法：
 *   node tools/mobile-perf/run.mjs                 # 打印指标 + 与预算比较
 *   node tools/mobile-perf/run.mjs --json          # 只输出 JSON（给门禁/看板用）
 *   node tools/mobile-perf/run.mjs --pairs=3       # 新建浏览器上下文及同会话再次打开，输出匿名 JSON
 *   node tools/mobile-perf/run.mjs --update-budget # 把这次的实测写成新预算
 *
 * 指标（都在聊天页，用最长的空闲会话）：
 *   firstContentMs  首次出现消息行的时间
 *   scrollFps       连续滚动 1.5 秒的平均帧率（rAF 间隔推算）
 *   inputLatencyMs  往输入框敲一个字到 React 启用发送按钮的时间（中位数，取 5 次）
 *
 * 耗时设上限，帧率设下限；预算写在 tools/mobile-perf/budget.json。
 */
import { writeFile } from 'node:fs/promises'
import { PAIR_DEVICE_ID } from '../lib/pair-cookie.mjs'
import { BASE, WORKSPACE, chatUrl, launchBrowser, rpc } from '../mobile-scenarios/lib/env.mjs'
import { loadPerformanceBudget, PERFORMANCE_BUDGET_FILE, validatePerformanceBudget } from './perf-budget.mjs'
import { installInputLatencyProbe } from './input-probe.mjs'
import { measurePairs, summarizeReplay } from './replay.mjs'
import { selectIdlePerformanceSession } from './session-selection.mjs'

const jsonOnly = process.argv.includes('--json')
const updateBudget = process.argv.includes('--update-budget')
const headed = process.argv.includes('--headed')
const paired = process.argv.find(arg => arg.startsWith('--pairs='))
const repeat = paired ? Number(paired.slice('--pairs='.length)) : 0
if (paired && (!Number.isInteger(repeat) || repeat < 1 || repeat > 20 || updateBudget)) throw new Error('Use --pairs=1..20 without --update-budget')

/** 挑一条历史最长的会话（长会话才压得出问题）。 */
async function pickLongSession() {
  const explicit = process.env.PALM_SESSION || undefined
  const ranked = explicit === undefined
    ? ((await rpc('session.list', { workspaceId: WORKSPACE }))?.value?.items ?? [])
    .map(item => ({
      id: item.sessionId ?? item.id,
      turns: item.projections?.values?.sessionStats?.turns ?? 0,
    }))
    .filter(entry => typeof entry.id === 'string' && entry.id !== '')
    .sort((a, b) => b.turns - a.turns)
    : []
  return await selectIdlePerformanceSession(
    ranked.map(entry => entry.id),
    sessionId => rpc('mobile.turnState', { sessionId }),
    explicit,
  )
}

const budget = await loadPerformanceBudget()
let sessionId
try {
  sessionId = await pickLongSession()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

async function measureInput(page) {
  const input = page.locator('textarea.chat-input')
  await input.waitFor({ state: 'visible', timeout: 5_000 })
  if (!await page.evaluate(installInputLatencyProbe)) {
    throw new Error('需要空闲会话和空白输入框，已保留现有草稿。')
  }
  try {
    for (let index = 0; index < 5; index += 1) {
      await input.press('x')
      await page.waitForFunction(count => window.__palmPerfInputProbe?.samples.length === count,
        index + 1, { timeout: 5_000 })
      await input.press('Backspace')
      await page.waitForSelector('button.chat-send:disabled:not(.chat-send-stop, .chat-send-queued)', {
        timeout: 5_000,
      })
    }
    const samples = await page.evaluate(() => window.__palmPerfInputProbe.samples)
    return Math.ceil(samples.sort((a, b) => a - b)[2])
  } finally {
    await page.evaluate(() => window.__palmPerfInputProbe?.dispose())
    if (await input.inputValue() === 'x') await input.fill('')
  }
}

async function measure(page, onReady) {
  await page.goto(chatUrl(sessionId, { debug: false }), { waitUntil: 'domcontentloaded' })
  const firstContent = await page.waitForFunction(() => {
    const box = document.querySelector('.chat-scroll')
    if (!box) return false
    const view = box.getBoundingClientRect()
    for (const row of box.querySelectorAll('[data-message-id]')) {
      const rect = row.getBoundingClientRect()
      if (rect.height && rect.bottom > view.top && rect.top < view.bottom) return Math.ceil(performance.now())
    }
    return false
  }, undefined, { timeout: 10_000 })
  const firstContentMs = await firstContent.jsonValue()
  await page.waitForTimeout(1500)
  if (onReady) await onReady(page)

  const scrollFps = await page.evaluate(async () => {
    const box = document.querySelector('.chat-scroll')
    if (!box || !box.clientHeight || box.scrollHeight <= box.clientHeight) {
      throw new Error('会话没有可滚动内容，无法测量滚动帧率。')
    }
    // 让跟随状态机识别读者主动上翻，避免贴底补偿与采样竞争。
    box.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -24 }))
    let direction = -1
    let moved = 0
    let last = box.scrollTop
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const start = await frame()
    let now = start
    while (now - start < 1500) {
      if (last <= 0) direction = 1
      else if (last + box.clientHeight >= box.scrollHeight - 1) direction = -1
      box.scrollTop = last + direction * 24
      now = await frame()
      const top = box.scrollTop
      if (top !== last) moved++
      last = top
    }
    return Math.round(1000 * moved / (now - start))
  })
  const inputLatencyMs = await measureInput(page)
  return { firstContentMs, scrollFps, inputLatencyMs }
}

const browser = await launchBrowser(headed)
const openContext = async () => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    // Replay routing must cover every request, including subsequent navigations.
    ...(repeat ? { serviceWorkers: 'block' } : {}),
  })
  await context.addCookies([{ name: 'dsh_pair', value: PAIR_DEVICE_ID, url: BASE }])
  return context
}
let metrics
try {
  if (repeat) {
    const pairs = await measurePairs(repeat, openContext, measure, sessionId)
    const summary = summarizeReplay(pairs, budget)
    console.log(JSON.stringify({ summary, budget, pairs }))
    process.exitCode = summary.cold.failed.length || summary.warm.failed.length ? 1 : 0
  } else {
    metrics = await measure(await (await openContext()).newPage())
  }
} finally {
  await browser.close()
}
if (repeat) process.exit(process.exitCode ?? 0)

const { firstContentMs, scrollFps, inputLatencyMs } = metrics
const measured = { sessionId, ...metrics }
const checks = [
  { key: 'firstContentMs', ok: firstContentMs > 0 && firstContentMs <= budget.firstContentMs, budget: budget.firstContentMs },
  { key: 'scrollFps', ok: scrollFps >= budget.scrollFps, budget: budget.scrollFps, direction: 'min' },
  { key: 'inputLatencyMs', ok: inputLatencyMs > 0 && inputLatencyMs <= budget.inputLatencyMs, budget: budget.inputLatencyMs },
]
const failed = checks.filter(check => !check.ok)

if (jsonOnly) {
  console.log(JSON.stringify({ measured, budget, failed: failed.map(check => check.key) }, null, 2))
} else {
  console.log(`会话 ${String(sessionId).slice(0, 20)}｜宿主 ${BASE}\n`)
  console.log('指标            实测      预算      结论')
  const rows = [
    ['首屏(ms)', measured.firstContentMs, budget.firstContentMs, '≤'],
    ['滚动帧率', measured.scrollFps, budget.scrollFps, '≥'],
    ['输入延迟(ms)', measured.inputLatencyMs, budget.inputLatencyMs, '≤'],
  ]
  for (const [index, [name, value, limit, symbol]] of rows.entries()) {
    const pass = checks[index].ok
    console.log(`${String(name).padEnd(14)}${String(value).padEnd(10)}${symbol}${String(limit).padEnd(8)}${pass ? 'PASS' : 'FAIL'}`)
  }
  console.log(failed.length === 0 ? '\n结论：性能预算内 ✓' : `\n结论：${failed.length} 项超预算 ✗`)
}

if (updateBudget) {
  const next = validatePerformanceBudget(metrics)
  await writeFile(PERFORMANCE_BUDGET_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8')
  if (!jsonOnly) console.log('已把这次实测写成新预算（budget.json）')
}

process.exit(failed.length === 0 ? 0 : 1)
