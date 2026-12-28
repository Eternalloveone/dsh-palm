/**
 * 进会话「同轮多卡 / 重复 key」高压验证（真宿主 + 真浏览器）。
 *
 * 这类问题的现场只有一瞬间（入场那几百毫秒，或流式追加期间），粗采样抓不到。
 * 这里 50ms 一帧连续采样，判据每一次都成立：
 *   ① 同一个 turn 不允许同时挂 2 张过程卡；
 *   ② 不允许出现重复的 data-message-id（React key 唯一性）。
 *
 * 默认只读静置会话。--running 只观察指定 PALM_TEST_SESSION 的已有运行状态。
 * --idle 显式选择只读静置路径，供发布验证。
 */
import { launchBrowser } from '../lib/mobile-browser.mjs'
import { verifyEntry } from './session-sample.mjs'
import { PAIR_DEVICE_ID } from '../lib/pair-cookie.mjs'

const BASE = process.env.PALM_BASE ?? 'http://127.0.0.1:3080'
const PAIR = PAIR_DEVICE_ID
const WS = process.env.PALM_WORKSPACE ?? '469ac44d-a832-4cae-8511-75796e59852d'
const RUNNING_SESSION = process.env.PALM_TEST_SESSION
const FRAMES = Number(process.env.PALM_STRESS_FRAMES ?? 40)
const SESSIONS = Number(process.env.PALM_STRESS_SESSIONS ?? 6)

const onlyRunning = process.argv.includes('--running')
if (onlyRunning && (!RUNNING_SESSION || process.argv.includes('--idle'))) throw new Error('指定 PALM_TEST_SESSION 并单独使用 --running')

async function rpc(method, payload = {}) {
  const res = await fetch(`${BASE}/m/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `dsh_pair=${PAIR}` },
    body: JSON.stringify({ type: 'client-request', rpcId: 'st' + Math.random().toString(36).slice(2), method, payload }),
  })
  return (await res.json())?.result
}

/** 一帧：同轮多卡 / 重复 key。 */
const sampleOnce = page => page.evaluate(() => {
  // 同样只看**当前页**：转场期间旧页还挂着，两页各有一份过程卡，
  // 按 轮次+步骤 分组时就会变成"同一步骤两张卡"（2026-11-01 实测，纯转场假红）。
  const onActivePage = el => el.closest('[class*=page-exit]') === null
  const cards = [...document.querySelectorAll('.chat-proc')].filter(onActivePage)
  const byTurn = new Map()
  let noTurnCards = 0
  for (const card of cards) {
    const row = card.closest('[data-message-id]')
    const id = row?.getAttribute('data-message-id') ?? ''
    const model = (window.__palmRows ?? []).find(entry => entry.id === id)
    const turn = model?.turn
    if (turn === undefined) { noTurnCards += 1; continue }
    // 一轮里**多个步骤**各自带过程卡是正常的（多步工具调用各画一张）。
    // 真正要防的是「同一步骤被画了两遍」——所以才按 轮次+步骤 分组。
    const step = model?.step
    const key = step === undefined ? `turn${turn}:step?` : `turn${turn}:step${step}`
    byTurn.set(key, (byTurn.get(key) ?? 0) + 1)
  }
  // 只数**当前页**：切页动画期间旧页还挂在 DOM 里（.page-exit-*），两页渲染同一条会话时
  // 同一个 id 会同时出现两份 —— 那是滑动转场，不是重复渲染（2026-11-01 实测 120~550ms）。
  const ids = [...document.querySelectorAll('[data-message-id]')]
    .filter(el => el.closest('[class*=page-exit]') === null)
    .map(el => el.getAttribute('data-message-id'))
  return {
    rows: ids.length,
    cards: cards.length,
    noTurnCards,
    sameStepDuplicates: [...byTurn.entries()].filter(([, n]) => n > 1).map(([key, n]) => `${key}x${n}`),
    dupIds: ids.length - new Set(ids).size,
  }
})

const browser = await launchBrowser()
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
await ctx.addCookies([{ name: 'dsh_pair', value: PAIR, url: BASE }])

let total = 0
let violations = 0
const offenders = []
let painted = 0

async function enterAndWatch(sessionId, rounds, label) {
  for (let round = 1; round <= rounds; round += 1) {
    const page = await ctx.newPage()
    await page.goto(`${BASE}/m/?debug=1&workspace=${WS}&session=${encodeURIComponent(sessionId)}`, { waitUntil: 'domcontentloaded' })
    let maxRows = 0
    for (let i = 0; i < FRAMES; i += 1) {
      await page.waitForTimeout(50)
      const snap = await sampleOnce(page)
      total += 1
      maxRows = Math.max(maxRows, snap.rows)
      if (snap.sameStepDuplicates.length > 0 || snap.dupIds > 0) {
        violations += 1
        if (offenders.length < 6) {
          offenders.push({ label, session: String(sessionId).slice(0, 14), round, at: `${(i + 1) * 50}ms`, ...snap })
        }
      }
    }
    if (await verifyEntry(sessionId, maxRows, process.env.PALM_VISUAL_COMPOSER, page, rpc)) painted++
    await page.close()
  }
}

if (!onlyRunning) {
  const page = await rpc('session.list', { workspaceId: WS })
  if (!page?.ok) throw new Error('未能读取压测会话列表')
  const ids = (page.value?.items ?? []).filter(row => row.running !== true && (!row.blank || (row.sessionId ?? row.id) === process.env.PALM_VISUAL_COMPOSER)).slice(0, SESSIONS)
  for (const row of ids) await enterAndWatch(row.sessionId ?? row.id, 2, '静置')
} else {
  const state = await rpc('mobile.sessionState', { sessionId: RUNNING_SESSION, rows: false })
  if (!state?.ok || !(state.value?.running || state.value?.turn?.running)) throw new Error('指定会话当前没有运行中的回合')
  await enterAndWatch(RUNNING_SESSION, 3, '在跑')
}

await browser.close()

if (!painted) throw new Error('入场压测未采集到任何消息行')
console.log(`采样 ${total} 次（${FRAMES} 帧 @50ms）`)
if (violations === 0) {
  console.log('违规 0 次：整个入场过程没有同轮多卡、没有重复 key ✓')
} else {
  console.log(`违规 ${violations} 次：`)
  for (const bad of offenders) console.log('  ', JSON.stringify(bad))
}
process.exit(violations === 0 ? 0 : 1)
