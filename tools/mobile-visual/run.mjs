/**
 * 手机端**视觉回归**（截图比对）。
 *
 * 为什么要有它：现在所有判据都是 DOM/几何层面，"卡片看着不对""按钮变胖了"
 * 这类问题只能靠肉眼。这里把四个关键界面截下来，和基线逐像素比，超过阈值就失败。
 *
 * 用法：
 *   node tools/mobile-visual/run.mjs             # 和基线比
 *   node tools/mobile-visual/run.mjs --update    # 用当前画面重建基线（人工确认过才做）
 *   node tools/mobile-visual/run.mjs --headed
 *
 * 实现说明：不引第三方图像库 —— 把两张 PNG 都塞进浏览器里，用 canvas 逐像素比。
 * 阈值按"有明显差异的像素占比"算（默认 1.5%），字体抗锯齿不会被判红。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { PAIR_DEVICE_ID } from '../lib/pair-cookie.mjs'
import { BASE, WORKSPACE, chatUrl, launchBrowser, pressAndWait, rpc } from '../mobile-scenarios/lib/env.mjs'

const BASELINE_DIR = new URL('./baseline/', import.meta.url)
const REPORT_DIR = new URL('./reports/', import.meta.url)
const update = process.argv.includes('--update')
const headed = process.argv.includes('--headed')
/** 明显差异的像素占比上限（%）。 */
const DIFF_THRESHOLD_PCT = 1.5

/**
 * 要盯的界面。
 *
 * ⚠️ **不能整页截聊天页**：那里的内容一直在变（流式输出、你自己的会话），
 * 两次连续截图就能差 28%（实测）。所以聊天页只截**输入区**（静态、且是最常被改的
 * 那块：按钮、权限条、上下文环），正文交给验收 SOP 的几何判据。
 */

/**
 * 反复 tap 一个 Playwright locator，直到目标屏自己的标记出现。
 *
 * 不能用 env.mjs 的 pressAndWait 传 `:has-text()` 选择器：它的兜底路径走
 * `document.querySelector`，那里不认识 Playwright 扩展语法（实测直接 SyntaxError）。
 * 这里把 locator 留给 Playwright 解析，兜底也只 tap/click。
 */
async function tapUntil(page, locator, marker, { settle = 0 } = {}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const target = locator.first()
    try {
      await target.tap({ timeout: 6_000 })
    } catch {
      await target.click({ timeout: 6_000 }).catch(() => {})
    }
    const appeared = await page.waitForSelector(marker, { timeout: 4_000 }).then(() => true).catch(() => false)
    if (appeared) {
      if (settle > 0) await page.waitForTimeout(settle)
      return
    }
    // 页面切换动画期间 tap 可能落在错位的坐标上（实测 x=364）：再补一次 click。
    await target.click({ timeout: 6_000 }).catch(() => {})
    const clicked = await page.waitForSelector(marker, { timeout: 4_000 }).then(() => true).catch(() => false)
    if (clicked) {
      if (settle > 0) await page.waitForTimeout(settle)
      return
    }
  }
  await page.waitForSelector(marker, { timeout: 12_000 })
}

/**
 * 按可见文字派发一次原生 click。
 *
 * 这条路径只用于**视觉基线**的导航：移动端触摸模拟偶尔把 tap 落在动画中的
 * 错位坐标上（实测设置页偶发进不去），而这里要的是"入口能到达目标屏"，
 * 不是复测手势。React 的合成事件监听原生 click，派发即可触发 onClick。
 */
async function domClickByText(page, selector, text) {
  await page.evaluate(([sel, wanted]) => {
    const target = [...document.querySelectorAll(sel)]
      .find(node => (node.textContent ?? '').includes(wanted))
    target?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }, [selector, text])
}

/** 从 ⋯ 菜单进设置：菜单展开有动画，点太早会落在错位坐标上。 */
async function openSettings(page) {
  // 2026-12-15：设置入口已搬到会话抽屉底部（旧的「更多 → 设置」菜单项不存在了）。
  await page.waitForSelector('[aria-label="会话抽屉"]', { timeout: 20_000 })
  await page.waitForTimeout(500)
  await page.locator('[aria-label="会话抽屉"]').first().click()
  await page.waitForSelector('.palm-drawer-tool', { timeout: 10_000 })
  await page.waitForTimeout(500)
  await page.locator('.palm-drawer-tool', { hasText: '设置' }).first().click()
  await page.waitForSelector('[aria-label="搜索设置"]', { timeout: 15_000 })
  await page.waitForTimeout(900)
}

/** 每屏都从 about:blank 重新进：抽屉/设置不会随同 URL goto 自动重置。 */
async function openChat(page, wait = 2500, target = sessionId) {
  await page.goto('about:blank')
  await page.goto(chatUrl(target), { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[aria-label="会话抽屉"]', { timeout: 20000 })
  await page.waitForTimeout(wait)
  if (target && await page.evaluate(id => JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}').sessionId !== id, target)) {
    throw new Error('实际打开的会话与视觉样本不一致')
  }
}

/**
 * 抽屉里是**活数据**：标题、时间、在跑状态、余额每次都会变 → 像素基线必然对不上。
 * 截图前把会变的文本归一、去掉动态徽标/当前行标记（结构与图标不动），再拍；
 * 遮罩下面的聊天正文也藏掉（它同样在变）。这样比的是版式，不是内容。
 */
async function stabilizeDrawer(page) {
  await page.evaluate(() => {
    // 工作区名称和本机路径也会变。仅替换文字，保留下拉箭头。
    const name = document.querySelector('.palm-drawer-ws b')?.firstChild
    if (name?.nodeType === Node.TEXT_NODE) name.textContent = 'dsh-palm'
    const path = document.querySelector('.palm-drawer-ws small')
    if (path !== null) path.textContent = 'D:\\work\\dsh-palm'
    document.querySelectorAll('.palm-drawer-row').forEach((row, index) => {
      row.classList.remove('palm-drawer-row-current', 'palm-drawer-row-pinned')
      const title = row.querySelector('.palm-drawer-title')
      if (title !== null) title.textContent = `会话 ${String((index % 5) + 1).padStart(2, '0')}`
      row.querySelectorAll('.palm-strip-wrap, .palm-drawer-when, .palm-drawer-pin').forEach(node => node.remove())
    })
    document.querySelectorAll('.palm-drawer-bucket').forEach(node => { node.textContent = '分组' })
    const smalls = [...document.querySelectorAll('.palm-drawer-tool small')]
    if (smalls[0] !== undefined) smalls[0].textContent = '1 在跑 · 8 刚完成'
    if (smalls[1] !== undefined) smalls[1].textContent = '余额 ¥0.00'
    if (smalls[2] !== undefined) smalls[2].textContent = '默认外观'
    const chat = document.querySelector('.chat-scroll')
    if (chat !== null) chat.style.visibility = 'hidden'
  })
  await page.waitForTimeout(120)
}

const surfaces = [
  {
    id: 'chat-composer',
    title: '聊天输入区',
    async prepare(page) {
      await openChat(page, 3500, process.env.PALM_VISUAL_COMPOSER)
      await page.waitForSelector('textarea', { state: 'visible', timeout: 10000 })
      // Keep the randomly selected idle copy stable across pixel comparisons.
      await page.locator('textarea.chat-input').evaluate(input => {
        if (input.value || !input.placeholder) throw new Error('输入区基线要求空草稿且占位提示可见')
        input.placeholder = '让它做点什么'
      })
      if (process.env.PALM_VISUAL_COMPOSER && await page.locator('[data-message-id]').count()) {
        throw new Error('输入区基线要求空会话')
      }
    },
    // 固定截**视口最下面 300px**（输入区所在）：按 composer 实测高度去裁，
    // 排队条/附件芯片一出现高度就变，裁剪框跟着变 → 两次截图差 54%（实测）。
    async clip() {
      return { x: 0, y: 544, width: 390, height: 300 }
    },
  },
  {
    id: 'drawer',
    title: '会话抽屉',
    // 抽屉是唯一导航（2026-11-08）：身份区、新建、搜索、分组、底部三入口。
    // 会话行本身会变，但整屏是浮层，遮罩下的正文不参与比对。
    async prepare(page) {
      await openChat(page, 2500)
      await pressAndWait(page, '[aria-label="会话抽屉"]', '.palm-drawer', { settle: 700 })
      await stabilizeDrawer(page)
    },
  },
  /* ── P6 迁出来的独立页（原来都是浮层，没有像素基线） ───────────────
     每一条都用**真实导航路径**进入：直接 goto 深链会绕过点击链路，
     那样即使入口坏了基线也照样绿。2026-11-08 后设置从 ⋯ 菜单进、产物从抽屉进。 */
  {
    id: 'settings',
    title: '设置页',
    // 用量那一行是活的（已用金额会变），给它单独的阈值；其余界面仍按 1.5%。
    threshold: 4,
    async prepare(page) {
      await openChat(page, 2500)
      await openSettings(page)
    },
  },
  {
    id: 'appearance',
    title: '外观页',
    async prepare(page) {
      await openChat(page, 2500)
      await openSettings(page)
      // 2026-12-15：设置里的外观按行进入（标题「外观 / 字号、密度（明暗跟皮肤走）」）。
      await domClickByText(page, '.palm-spec-row', '字号、密度')
      await page.waitForTimeout(900)
    },
  },
  {
    id: 'artifacts',
    title: '产物页',
    async prepare(page) {
      await openChat(page, 3000, process.env.PALM_VISUAL_ARTIFACTS)
      await page.waitForTimeout(300)
      await page.locator('[aria-label="更多"]').first().click()
      await page.waitForSelector('[role="menuitem"]', { timeout: 5000 })
      await domClickByText(page, '[role="menuitem"]', '这一轮的产物')
      await page.waitForSelector('.artifacts-page-sub', { timeout: 15_000 })
      await page.waitForTimeout(700)
      if (process.env.PALM_VISUAL_ARTIFACTS && !/^1 个文件/.test(await page.locator('.artifacts-page-sub').innerText())) {
        throw new Error('产物基线要求一条单文件记录')
      }
    },
  },
]

async function pickSession() {
  const list = (await rpc('session.list', { workspaceId: WORKSPACE }))?.value?.items ?? []
  const entries = list
    .map(item => ({
      id: item.sessionId ?? item.id,
      turns: item.projections?.values?.sessionStats?.turns ?? 0,
      running: item.running === true,
    }))
    .filter(entry => typeof entry.id === 'string' && entry.id !== '')
  // 日常长会话和视觉样本分开指定。未设置时仍按空闲优先、ID 排序选取。
  const ranked = entries
    // 优先挑**空闲**会话：在跑的会话输入区有排队条/停止按钮，截两次差 12%（实测）。
    // 同为空闲时按 id 排序（不是 turns/时间）：后两者会随活动变化，导致两次运行
    // 挑中不同会话，基线自然对不上（实测 chat-composer 相差 26%）。
    .sort((a, b) => Number(a.running) - Number(b.running) || String(a.id).localeCompare(String(b.id)))
  if (!ranked.length) throw new Error('视觉检查没有可读取的会话')
  return ranked[0].id
}

/** 在浏览器里比两张 PNG，返回"明显差异像素占比"。 */
async function diffRatio(page, baselineDataUrl, currentDataUrl) {
  return await page.evaluate(async ([a, b]) => {
    const load = src => new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = reject
      image.src = src
    })
    const [left, right] = await Promise.all([load(a), load(b)])
    const width = Math.min(left.width, right.width)
    const height = Math.min(left.height, right.height)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (ctx === null) return -1
    ctx.drawImage(left, 0, 0)
    const leftData = ctx.getImageData(0, 0, width, height).data
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(right, 0, 0)
    const rightData = ctx.getImageData(0, 0, width, height).data
    let different = 0
    for (let i = 0; i < leftData.length; i += 4) {
      const delta = Math.abs(leftData[i] - rightData[i])
        + Math.abs(leftData[i + 1] - rightData[i + 1])
        + Math.abs(leftData[i + 2] - rightData[i + 2])
      if (delta > 24) different += 1
    }
    const total = width * height
    return total === 0 ? -1 : (different / total) * 100
  }, [baselineDataUrl, currentDataUrl])
}

const sessionId = await pickSession()
await mkdir(BASELINE_DIR, { recursive: true })
await mkdir(REPORT_DIR, { recursive: true })

const browser = await launchBrowser(headed)
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
await context.addCookies([{
  name: 'dsh_pair',
  value: PAIR_DEVICE_ID,
  url: BASE,
}])
const page = await context.newPage()
const results = []

for (const surface of surfaces) {
  await surface.prepare(page)
  const shotPath = new URL(`${surface.id}.png`, BASELINE_DIR)
  const clip = surface.clip === undefined ? undefined : await surface.clip(page)
  const buffer = clip === null
    ? await page.screenshot({ fullPage: false })
    : await page.screenshot({ fullPage: false, ...(clip === undefined ? {} : { clip }) })

  if (update) {
    await writeFile(shotPath, buffer)
    results.push({ id: surface.id, title: surface.title, action: 'updated' })
    continue
  }

  let baseline
  try {
    baseline = await readFile(shotPath)
  } catch {
    results.push({ id: surface.id, title: surface.title, action: 'no-baseline' })
    continue
  }
  const asUrl = data => `data:image/png;base64,${data.toString('base64')}`
  const ratio = await diffRatio(page, asUrl(baseline), asUrl(buffer))
  const ok = ratio >= 0 && ratio <= (surface.threshold ?? DIFF_THRESHOLD_PCT)
  results.push({
    id: surface.id,
    title: surface.title,
    threshold: surface.threshold ?? DIFF_THRESHOLD_PCT,
    diffPct: Number(ratio.toFixed(2)),
    ok,
  })
  // 失败时把"现在长什么样"存下来：CI 里只有数字没人看得懂，得能翻出图。
  if (!ok || process.env.PALM_VISUAL_SAVE === '1') {
    await mkdir(REPORT_DIR, { recursive: true })
    await writeFile(new URL(`${surface.id}.png`, REPORT_DIR), buffer)
  }
}

await browser.close()

const failed = results.filter(result => result.ok === false)
if (update) {
  console.log(`已更新基线：${results.map(result => result.id).join('、')}（目录 tools/mobile-visual/baseline/）`)
  process.exit(0)
}

console.log('界面        差异占比   阈值    结论')
for (const result of results) {
  if (result.action === 'no-baseline') {
    console.log(`${result.title.padEnd(10)}—          —       SKIP（没有基线，先跑 --update）`)
    continue
  }
  console.log(`${result.title.padEnd(10)}${String(result.diffPct).padEnd(10)}≤${result.threshold}%   ${result.ok ? 'PASS' : 'FAIL'}`)
}
await writeFile(new URL('latest.json', REPORT_DIR), JSON.stringify({ at: new Date().toISOString(), results }, null, 2), 'utf8')
const missing = results.filter(result => result.action === 'no-baseline').length
console.log(failed.length || missing ? `\n结论：${failed.length} 个界面有差异，${missing} 个缺少基线` : '\n结论：视觉无回归 ✓')
process.exit(failed.length || (process.env.PALM_VERIFY_STRICT === '1' && (missing || !results.length)) ? 1 : 0)
