/**
 * 「过程条消失」高压验证（真宿主 + 真浏览器，50ms 采样）。
 *
 * 这是同一个症状第三次复发后的守卫：只要"这一轮在跑"，屏幕上就必须有过程卡，
 * 而且**一旦出现就不许消失**；同时不许出现写着"已完成"的卡。
 *
 * 三种现场都跑：
 *   A. 在跑会话，反复进/出 10 次（每次采样 2 秒）
 *   B. 静置会话，逐个进 1 次（历史行/交付卡不许减少、不许被改写）
 *   C. 跨会话往返（聊天 → 抽屉 → 换会话 → 抽屉 → 回来）
 *
 * 默认只读 B/C。--running 配合 PALM_TEST_SESSION 还可观察已在运行的回合。
 */
import { launchBrowser } from '../lib/mobile-browser.mjs'
import { verifyEntry } from './session-sample.mjs'
import { PAIR_DEVICE_ID } from '../lib/pair-cookie.mjs'

const BASE = process.env.PALM_BASE ?? 'http://127.0.0.1:3080'
const PAIR = PAIR_DEVICE_ID
const WS = process.env.PALM_WORKSPACE ?? '469ac44d-a832-4cae-8511-75796e59852d'
const ENTRIES = Number(process.env.PALM_PROC_ENTRIES ?? 10)
const FRAMES = Number(process.env.PALM_PROC_FRAMES ?? 40)
const IDLE_SESSIONS = Number(process.env.PALM_PROC_IDLE ?? 6)

async function rpc(method, payload = {}) {
  const res = await fetch(`${BASE}/m/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `dsh_pair=${PAIR}` },
    body: JSON.stringify({ type: 'client-request', rpcId: 'q' + Math.random().toString(36).slice(2), method, payload }),
  })
  return (await res.json())?.result
}

/** 一帧现场。 */
const sampleOnce = page => page.evaluate(() => {
  const cards = [...document.querySelectorAll('.chat-turn-tail')]
  const body = document.body.innerText ?? ''
  const rows = window.__palmRows ?? []
  // 关键：只在"数据里确实有过程内容"时才要求屏幕上有过程卡。
  // 否则加载中的那几百毫秒会被误判成"过程条消失"（首轮压测就是这么误报 90 条的）。
  const withTools = rows.filter(row => row.kind === 'assistant' && (row.tools?.length ?? 0) > 0)
  const hasProcessData = withTools.length > 0 || rows.some(row => (
    row.kind === 'assistant' && ((row.flow?.length ?? 0) > 0 || (row.reasoning ?? '') !== '')
  ))
  return {
    rows: document.querySelectorAll('[data-message-id]').length,
    modelRows: rows.length,
    withTools: withTools.length,
    hasProcessData,
    proc: document.querySelectorAll('.chat-proc').length,
    doneCards: cards.filter(card => /已完成/.test(card.textContent ?? '')).length,
    running: /生成中|深度求索中|正在/.test(body),
    firstCardText: (cards[0]?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 24),
    // 按行 id 记录每张卡的文案：**同一张卡**被改写才算改写。
    // 以前比"第一张卡"的文案 —— 旧卡被新卡挤到后面时当然会变，那是假失败（实测两条）。
    cardTextById: cards.reduce((acc, card) => {
      const row = card.closest('[data-message-id]')
      const id = row?.getAttribute('data-message-id') ?? ''
      if (id === '') return acc
      acc[id] = (card.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)
      return acc
    }, {}),
  }
})

const browser = await launchBrowser()
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
await ctx.addCookies([{ name: 'dsh_pair', value: PAIR, url: BASE }])

let frames = 0
const violations = []
const note = (kind, detail) => violations.push({ kind, detail })

const running = process.argv.includes('--running')
const SID = running ? process.env.PALM_TEST_SESSION : undefined
if (running && (!SID || process.argv.includes('--idle'))) throw new Error('指定 PALM_TEST_SESSION 并单独使用 --running')
let procEverSeen = 0
const entryStats = []

if (SID) {
  const state = await rpc('mobile.sessionState', { sessionId: SID, rows: false })
  if (!state?.ok || !(state.value?.running || state.value?.turn?.running)) throw new Error('指定会话当前没有运行中的回合')
  console.log(`A 段：只读观察现有回合，反复进入 ${ENTRIES} 次`)
}
for (let entry = 1; SID !== undefined && SID !== '' && entry <= ENTRIES; entry += 1) {
  const page = await ctx.newPage()
  await page.goto(`${BASE}/m/?debug=1&workspace=${WS}&session=${encodeURIComponent(SID)}`, { waitUntil: 'domcontentloaded' })
  let sawProc = false
  let framesWithProcessData = 0
  for (let i = 0; i < FRAMES; i += 1) {
    await page.waitForTimeout(50)
    const snap = await sampleOnce(page)
    frames += 1
    if (snap.hasProcessData) framesWithProcessData += 1
    // 数据层消失：这一次进入里明明出现过过程数据（工具/思考/flow），后来又没了。
    // 这不是"卡片没画出来"，而是**行被换掉了** —— 真机上表现同样是过程条消失。
    if (framesWithProcessData > 0 && !snap.hasProcessData && snap.rows > 0) {
      note('process-data-dropped', { entry, at: `${(i + 1) * 50}ms`, rows: snap.rows })
    }
    if (snap.proc > 0) sawProc = true
    // 判据一：数据里已经有过程内容（工具/思考/flow），屏幕上却没有过程卡 → 真·消失
    if (snap.hasProcessData && snap.proc === 0) {
      note('proc-missing-while-running', { entry, at: `${(i + 1) * 50}ms`, rows: snap.rows, withTools: snap.withTools })
    }
    // 判据二：在跑却出现"已完成"卡
    if (snap.running && snap.rows > 0 && snap.doneCards > 0) {
      note('done-card-while-running', { entry, at: `${(i + 1) * 50}ms`, doneCards: snap.doneCards })
    }
    // 判据三：本次进入里过程卡出现过，随后在"仍有过程数据"的情况下归零
    if (sawProc && snap.proc === 0 && snap.hasProcessData) {
      note('proc-vanished-after-appearing', { entry, at: `${(i + 1) * 50}ms` })
    }
  }
  if (sawProc) procEverSeen += 1
  // 逐次记录：没出现过程卡的那些进入，是不是"这段时间里根本没有过程数据"
  // （例如刚好赶在回合切换的空档）——区分"真丢卡"和"本来就没有卡可画"。
  entryStats.push({ entry, sawProc, framesWithProcessData })
  await page.close()
}
if (SID) console.log(`   出现过程卡的进入次数：${procEverSeen}/${ENTRIES}`)
const missed = entryStats.filter(stat => !stat.sawProc)
for (const stat of missed) {
  console.log(`   未出卡的进入 #${stat.entry}：该次采样窗口里有过程数据的帧数=${stat.framesWithProcessData}`)
  // 有过程数据却没卡，前面的判据已经记违规了；这里只区分"本来就没数据"
  if (stat.framesWithProcessData === 0) console.log('     → 这段时间本来就没有过程数据（回合空档），不算问题')
}
if (SID !== undefined && SID !== '' && procEverSeen === 0) note('never-showed-proc', { entries: ENTRIES })

// ── B. 静置会话：历史行与交付卡不许减少 ────────────────────────────────
const list = (await rpc('session.list', { workspaceId: WS }))?.value?.items ?? []
const idleIds = []
const candidates = list.filter(row => !row.running && (!row.blank || (row.sessionId ?? row.id) === process.env.PALM_VISUAL_COMPOSER))
  .map(row => row.sessionId ?? row.id).filter(id => id && id !== SID).slice(0, IDLE_SESSIONS)
if (!candidates.length) note('missing-idle-sessions', {})
console.log(`B 段：静置会话 ${candidates.length} 个，各进 1 次看是否稳定`)
for (const id of candidates) {
  const page = await ctx.newPage()
  await page.goto(`${BASE}/m/?debug=1&workspace=${WS}&session=${encodeURIComponent(id)}`, { waitUntil: 'domcontentloaded' })
  let previousRows = 0
  /** 每张卡（按行 id）上一次的文案：只有**同一张卡**被改写才算问题。 */
  const previousCardText = new Map()
  for (let i = 0; i < FRAMES; i += 1) {
    await page.waitForTimeout(50)
    const snap = await sampleOnce(page)
    frames += 1
    if (snap.rows < previousRows) note('rows-went-backwards', { session: String(id).slice(0, 13), at: `${(i + 1) * 50}ms`, from: previousRows, to: snap.rows })
    previousRows = Math.max(previousRows, snap.rows)
    // 会话**正在跑**时不判：这一轮还在产出，卡片本来就该跟着变。
    // 判据要的是"收工后同一张卡不再被改写"。
    const busy = await page.evaluate(() => {
      // 运行态只认输入区主键：在跑时它是「停止」（旧底部「输出中」状态行 2026-11-08 已删）。
      return document.querySelector('[aria-label="停止"]') !== null
    })
    if (!busy) {
      for (const [cardId, current] of Object.entries(snap.cardTextById ?? {})) {
        const previous = previousCardText.get(cardId)
        if (previous !== undefined && previous !== current) {
          note('card-text-rewritten', { session: String(id).slice(0, 13), at: `${(i + 1) * 50}ms`, from: previous, to: current })
        }
        previousCardText.set(cardId, current)
      }
    }
  }
  if (await verifyEntry(id, previousRows, process.env.PALM_VISUAL_COMPOSER, page, rpc)) idleIds.push(id)
  else console.log('   空会话的宿主历史和页面空态已核对')
  await page.close()
}

// ── C. 跨会话往返：聊天 → 抽屉 → 换会话 → 抽屉 → 回来 ─────────────────
if (idleIds.length < 2) throw new Error('跨会话往返至少需要两条有消息的静置会话')
console.log('C 段：跨会话往返（聊天 → 抽屉 → 换会话 → 回来）')
{
  const page = await ctx.newPage()
  await page.goto(`${BASE}/m/?debug=1&workspace=${WS}&session=${encodeURIComponent(idleIds[0] ?? '')}`, { waitUntil: 'domcontentloaded' })
  // 单一会话页（2026-11-08 起）：`?workspace=` 直接进上次的会话，没有独立列表页。
  // 「返回」这次由会话抽屉承担：打开 → 点另一行 → 再开 → 点回来。
  const waitChatRows = async (maxMs) => {
    let snap = await sampleOnce(page)
    const until = Date.now() + maxMs
    while (snap.rows === 0 && Date.now() < until) {
      await page.waitForTimeout(300)
      snap = await sampleOnce(page)
      frames += 1
    }
    return snap
  }
  const openDrawer = async () => {
    const button = page.getByRole('button', { name: '会话抽屉' }).first()
    if (await button.count() === 0) { note('drawer-button-missing', {}); return false }
    await button.click({ timeout: 15_000 })
    for (let i = 0; i < 25; i += 1) {
      await page.waitForTimeout(200)
      if (await page.evaluate(() => document.querySelectorAll('.palm-drawer-rows li').length > 0)) return true
    }
    note('drawer-rows-not-rendered', {})
    return false
  }
  const active = () => page.evaluate(() => JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}')?.sessionId)
  const switchTo = async (from, to) => {
    const target = page.locator('.palm-drawer-rows li').filter({ has: page.locator('.palm-drawer-row') })
    const index = await target.evaluateAll((nodes, id) => nodes.findIndex(node => node.dataset.sessionId === id), to)
    if (index < 0 || from === to) throw new Error('无法定位另一条静置会话')
    const selector = await page.evaluate(id => '.palm-drawer-rows li[data-session-id="' + CSS.escape(id) + '"] .palm-drawer-row', to)
    await page.locator(selector).click({ timeout: 15000 })
    await page.waitForFunction(id => {
      return JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}')?.sessionId === id
        && !document.querySelector('.palm-drawer') && !!document.querySelector('[data-message-id]')
    }, to, { timeout: 12000 })
  }
  const inChat = await waitChatRows(12_000)
  if (inChat.rows === 0) note('chat-empty-after-nav', { rows: inChat.rows })
  const original = await active()
  if (!original || original !== idleIds[0]) note('unexpected-initial-session', {})
  if (await openDrawer()) {
    const current = await page.locator('.palm-drawer-rows li:has(.palm-drawer-row-current)').getAttribute('data-session-id')
    const next = await page.locator('.palm-drawer-rows li').evaluateAll((nodes, ids) =>
      nodes.map(node => node.dataset.sessionId).find(id => ids.includes(id)), idleIds.slice(1))
    if (current !== original || !next) {
      note('drawer-no-switch-target', { visible: await page.locator('.palm-drawer-row').count() })
    } else {
      await switchTo(original, next)
      if (await openDrawer()) {
        await switchTo(next, original)
        console.log('   已核对会话标识变化并返回原会话')
      }
    }
  }
  await page.close()
}

await browser.close()

console.log(`\n采样 ${frames} 帧｜违规 ${violations.length} 条`)
for (const bad of violations.slice(0, 8)) console.log('  ✗', bad.kind, JSON.stringify(bad.detail).slice(0, 120))
console.log(violations.length ? '结论：仍有问题 ✗' : SID ? '运行中、历史和往返检查通过' : '静置历史和跨会话往返检查通过')
if (!SID) console.log('本轮只读静置会话，运行中过程条另用 --running 验证。')
process.exit(violations.length === 0 ? 0 : 1)
