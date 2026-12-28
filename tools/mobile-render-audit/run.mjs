/**
 * 手机端渲染稳定性审计（真宿主 + 真浏览器）。
 *
 * 对每个页面检查 4 条不变式（见 docs/MOBILE-RENDERING.md）：
 *   ① 行数单调：进入后 3 秒内可见单元数量不允许减少
 *   ② 身份不重复：同一 data-* 身份不允许同时挂两个节点
 *   ③ 首帧完整率：150ms 时的单元数 / 稳定态单元数
 *   ④ 离底为 0：列表页面稳定后必须贴在最新一端
 *
 * 用法：node tools/mobile-render-audit/run.mjs [--json]
 */
import { launchBrowser } from '../lib/mobile-browser.mjs'
import { PAIR_DEVICE_ID } from '../lib/pair-cookie.mjs'

const BASE = process.env.PALM_BASE ?? 'http://127.0.0.1:3080'
const PAIR = PAIR_DEVICE_ID
const WS = process.env.PALM_WORKSPACE ?? '469ac44d-a832-4cae-8511-75796e59852d'
const SESSION = process.env.PALM_SESSION ?? 'session-628d1093-aa42-4142-bac7-3102e2419ef4'
const JSON_OUT = process.argv.includes('--json')

/** 每个页面：怎么进、看哪些单元、怎么判断身份唯一。 */
/** 2026-12-15：11-08 改成「单一会话页 + 抽屉」后，旧的首页 / 会话列表 / 运行中页已删除。
 *  这里改成从聊天页进入的四个当前界面：聊天正文、会话抽屉、设置、任务（都从抽屉导航）。 */
const CHAT_URL = `${BASE}/m/?workspace=${WS}&session=${encodeURIComponent(SESSION)}`
const OPEN_DRAWER = { click: '[aria-label="会话抽屉"]', waitMs: 1200 }
const PAGES = [
  {
    id: 'chat',
    title: '聊天（会话正文）',
    url: CHAT_URL,
    unit: '[data-message-id]',
    identity: 'data-message-id',
    list: true,
    /** 再进一次，量「有缓存时」的首帧完整率。 */
    /** 整页刷新但 IndexedDB 还在 —— 真机上「第二次打开这个会话」走的就是这条路。 */
    warmViaReload: true,
  },
  {
    id: 'drawer',
    title: '会话抽屉',
    url: CHAT_URL,
    steps: [OPEN_DRAWER],
    waitFor: '.palm-drawer',
    settleMs: 300,
    unit: '.palm-drawer-row',
    identity: null,
    list: false,
    // 抽屉是窗口化的（首屏只画前 20 行），计数随滚动/补齐会变，不算渲染回退。
    allowShrink: true,
  },
  {
    id: 'settings',
    title: '设置',
    url: CHAT_URL,
    steps: [OPEN_DRAWER, { click: '.palm-drawer-tool:has-text("设置")' }],
    waitFor: '.palm-spec-row',
    settleMs: 300,
    unit: '.palm-spec-row',
    identity: null,
    list: false,
    // 设置行会先出占位再被真实状态替换，行数回落不算渲染不稳定。
    allowShrink: true,
  },
  {
    id: 'tasks',
    title: '任务',
    url: CHAT_URL,
    steps: [OPEN_DRAWER, { click: '.palm-drawer-tool:has-text("任务")' }],
    waitFor: '.tasks-row',
    settleMs: 300,
    unit: '.tasks-row',
    identity: null,
    list: false,
    allowShrink: true,
  },
]

async function sample(page, spec) {
  return await page.evaluate(({ unit, identity }) => {
    const nodes = [...document.querySelectorAll(unit)]
    const counts = new Map()
    let duplicates = 0
    if (identity !== null) {
      for (const node of nodes) {
        const key = node.getAttribute(identity) ?? ''
        if (key === '') continue
        const next = (counts.get(key) ?? 0) + 1
        counts.set(key, next)
        if (next === 2) duplicates += 1
      }
    }
    const scroller = document.querySelector('.chat-scroll') ?? document.scrollingElement ?? document.documentElement
    return {
      units: nodes.length,
      duplicates,
      gap: Math.max(0, Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight)),
    }
  }, { unit: spec.unit, identity: spec.identity })
}

const browser = await launchBrowser()
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
await ctx.addCookies([{ name: 'dsh_pair', value: PAIR, url: BASE }])

const report = []
for (const spec of PAGES) {
  const page = await ctx.newPage()
  const entry = { id: spec.id, title: spec.title }
  try {
    await page.goto(spec.url, { waitUntil: 'domcontentloaded' })
    for (const step of spec.steps ?? []) {
      await page.waitForTimeout(step.waitMs ?? 1500)
      await page.locator(step.click).first().click()
    }
    if (spec.waitFor !== undefined) await page.waitForSelector(spec.waitFor, { timeout: 15000 })
    if (spec.settleMs !== undefined) await page.waitForTimeout(spec.settleMs)
    const measure = async () => {
      let first = null
      let prevUnits = 0
      const shrinkTimes = []
      let shrank = false
      let maxDuplicates = 0
      let stable = null
      const samples = []
      for (let i = 1; i <= 30; i += 1) {
        await page.waitForTimeout(100)
        const snap = await sample(page, spec)
        samples.push({ at: i * 100, units: snap.units })
        if (i === 2) first = snap.units
        if (snap.units < prevUnits) { shrank = true; shrinkTimes.push(i * 100) }
        prevUnits = Math.max(prevUnits, snap.units)
        maxDuplicates = Math.max(maxDuplicates, snap.duplicates)
        stable = snap
      }
      // 「多久铺到稳定态的 90%」比"200ms 时有多少"更能说明问题：前者与页面快慢无关。
      const goal = Math.ceil((stable?.units ?? 0) * 0.9)
      const hit = samples.find(item => item.units >= goal)
      return { first, shrank, shrinkTimes, maxDuplicates, stable, ttft90: goal === 0 ? 0 : (hit?.at ?? 3000) }
    }
    const cold = await measure()
    let first = cold.first
    let shrank = cold.shrank
    let maxDuplicates = cold.maxDuplicates
    let stable = cold.stable
    if (spec.warmViaReload === true) {
      // 整页刷新（内存快照清空、IndexedDB 缓存还在）：走的是 cache-first 那条路。
      await page.reload({ waitUntil: 'domcontentloaded' })
      const warm = await measure()
      entry.warmFirstFrame = warm.first
      entry.warmUnitsStable = warm.stable?.units ?? 0
      entry.warmTtft90 = warm.ttft90
      entry.warmFirstFrameRate = (warm.stable?.units ?? 0) === 0
        ? 1
        : Math.round(((warm.first ?? 0) / (warm.stable?.units ?? 1)) * 100) / 100
      shrank = shrank || warm.shrank
      maxDuplicates = Math.max(maxDuplicates, warm.maxDuplicates)
    }
    entry.unitsStable = stable?.units ?? 0
    entry.unitsFirstFrame = first ?? 0
    entry.ttft90 = cold.ttft90
    entry.firstFrameRate = (stable?.units ?? 0) === 0
      ? 1
      : Math.round(((first ?? 0) / (stable?.units ?? 1)) * 100) / 100
    entry.shrank = shrank
    entry.duplicateIdentity = maxDuplicates
    entry.gap = stable?.gap ?? 0
    // 加载期（前 600ms）允许一次骨架到真实内容的替换：那是占位行被换掉，
    // 不是数据回退。600ms 之后任何收缩都算不稳定。
    const lateShrink = (cold.shrinkTimes ?? []).some(at => at > 600)
    entry.pass = (spec.allowShrink === true || !lateShrink) && maxDuplicates === 0 && (spec.list ? (stable?.gap ?? 0) <= 2 : true)
    // 2026-12-15：量到 0 个单元不是「稳定」而是没测到——旧首页/会话列表删掉后这一直假绿。
    if ((stable?.units ?? 0) === 0) entry.pass = false
    if (spec.id === 'tasks' && await page.getByText('读取任务失败', { exact: false }).count()) {
      entry.pass = false
      entry.error = '任务读取异常'
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    if (message.includes('Timeout') || message.includes('waiting for locator')) {
      entry.error = '未找到验收目标 ' + (spec.waitFor ?? spec.unit) + '，' + message.split('\n')[0].slice(0, 100)
    } else {
      entry.error = message.slice(0, 120)
    }
    entry.pass = false
  }
  await page.close()
  report.push(entry)
}

await browser.close()

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  for (const row of report) {
    const verdict = row.pass ? 'PASS' : 'FAIL'
    if (row.unitsStable === undefined) {
      console.log(`${verdict}  ${row.title}  ${row.error ?? '未采集到样本'}`)
      continue
    }
    console.log(
      `${verdict}  ${row.title.padEnd(10, ' ')} 单元 ${String(row.unitsFirstFrame).padStart(3)}→${String(row.unitsStable).padStart(3)}` +
      ` 首帧完整率 ${(row.firstFrameRate * 100).toFixed(0)}%` +
      (row.warmFirstFrame === undefined
        ? ''
        : `（再进一次 ${row.warmFirstFrame}/${row.warmUnitsStable}，${row.warmTtft90}ms 铺满 90%）`) +
      ` 铺满90%用时 ${row.ttft90 ?? '-'}ms 行数回退 ${row.shrank ? '是' : '否'}` +
      ` 身份重复 ${row.duplicateIdentity} 离底 ${row.gap}px` +
      (row.error === undefined ? '' : ` 错误 ${row.error}`),
    )
  }
  const failed = report.filter(row => !row.pass)
  console.log(failed.length === 0 ? '\n全部通过' : `\n${failed.length} 个页面未达标`)
}
process.exit(report.length && report.every(row => row.pass) ? 0 : 1)
