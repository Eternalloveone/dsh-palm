/**
 * DEPRECATED（2026-12-15）：这套用户旅程场景是按 11-08 前的「首页 + 会话列表 + 运行中」
 * 五屏架构写的，旧入口已经删除。带 PALM_PAIR 实跑会红（首页/会话列表量到 0 行、22 条判据红），
 * 已从 `pnpm verify --profile release` 退役，不再作为发布门禁。
 * 当前真机验收请看 tools/mobile-verify（67 条，2026-12-15 全绿）。
 * 留档仅供观看，别再修它来"变绿"。
 */
/**
 * 场景压测 runner。
 *
 * 用法：
 *   node tools/mobile-scenarios/run.mjs                       # 全部场景跑 1 遍
 *   node tools/mobile-scenarios/run.mjs --only=cross-page-round-trip
 *   node tools/mobile-scenarios/run.mjs --repeat=3            # 抓偶发
 *   node tools/mobile-scenarios/run.mjs --headed              # 看着跑
 *   node tools/mobile-scenarios/run.mjs --list                # 看有哪些场景
 *   node tools/mobile-scenarios/run.mjs --manual              # 连"会发消息"的场景一起跑（需 PALM_TEST_SESSION）
 *
 * 退出码：0 = 全部判据通过；1 = 有违规或场景报错。
 */
import { launch, rpc, waitUntilIdle, WORKSPACE } from './lib/env.mjs'

const args = process.argv.slice(2)
const has = name => args.includes(`--${name}`)
const valueOf = (name, fallback) => {
  const hit = args.find(arg => arg.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

const SCENARIOS = [
  (await import('./scenarios/cross-page-round-trip.mjs')).scenario,
  (await import('./scenarios/queue-while-running.mjs')).scenario,
  (await import('./scenarios/send-slow-response.mjs')).scenario,
  (await import('./scenarios/offline-queue-drain.mjs')).scenario,
  (await import('./scenarios/background-return.mjs')).scenario,
  (await import('./scenarios/long-session-window.mjs')).scenario,
  (await import('./scenarios/running-dot-lifecycle.mjs')).scenario,
  // 只读补充（2026-10-31）：搜索定位 / 断流补齐 / 长会话滚动 / 弱网
  (await import('./scenarios/search-and-jump.mjs')).scenario,
  (await import('./scenarios/reconnect-backfill.mjs')).scenario,
  (await import('./scenarios/long-scroll-anchor.mjs')).scenario,
  (await import('./scenarios/weak-network-3g.mjs')).scenario,
  // 只读补充（第二批）：多设备 / PWA 冷启 / 错误路径
  (await import('./scenarios/two-devices-same-session.mjs')).scenario,
  (await import('./scenarios/pwa-cold-start.mjs')).scenario,
  (await import('./scenarios/error-paths.mjs')).scenario,
  // 只读补充（第三批）：切会话保状态 / 回到底部 / 设置即时生效 / 图片与代码
  (await import('./scenarios/switch-session-keep-state.mjs')).scenario,
  (await import('./scenarios/new-message-while-reading.mjs')).scenario,
  (await import('./scenarios/settings-apply-instantly.mjs')).scenario,
  (await import('./scenarios/preview-media-and-code.mjs')).scenario,
  // 根治后的守卫：回合状态/交付卡必须以宿主结论为准
  (await import('./scenarios/turn-state-authoritative.mjs')).scenario,
  // 真机补充：长按选中复制、跑着时按停止
  (await import('./scenarios/select-and-copy.mjs')).scenario,
  (await import('./scenarios/stop-mid-turn.mjs')).scenario,
  // 真机补充：真失败要说清楚、多工作区不串
  (await import('./scenarios/send-really-fails.mjs')).scenario,
  (await import('./scenarios/workspace-isolation.mjs')).scenario,
  // 按「旅程 × 不变式」矩阵补的格子（见 tools/mobile-scenarios/model.mjs）
  (await import('./scenarios/home-stage-clarity.mjs')).scenario,
  (await import('./scenarios/list-operability-and-speed.mjs')).scenario,
  (await import('./scenarios/read-cache-first.mjs')).scenario,
  (await import('./scenarios/process-stage-copy.mjs')).scenario,
  (await import('./scenarios/error-stage-and-retry.mjs')).scenario,
  (await import('./scenarios/previous-content-kept-on-send.mjs')).scenario,
  (await import('./scenarios/session-rename-and-archive.mjs')).scenario,
  (await import('./scenarios/file-preview-failure.mjs')).scenario,
  (await import('./scenarios/running-state-latency.mjs')).scenario,
  // 会发消息（manual）：审批、命令行卡片、附件、子代理、输入法
  (await import('./scenarios/approval-decide.mjs')).scenario,
  (await import('./scenarios/command-card-lifecycle.mjs')).scenario,
  (await import('./scenarios/attachment-upload.mjs')).scenario,
  (await import('./scenarios/subagent-roundtrip.mjs')).scenario,
  (await import('./scenarios/ime-composing-send.mjs')).scenario,
]

if (has('list')) {
  for (const scenario of SCENARIOS) {
    const tags = [scenario.manual === true ? '[会发消息·manual]' : '', scenario.experimental === true ? '[实验性]' : '']
      .filter(tag => tag !== '').join(' ')
    console.log(`${scenario.id}\t${tags === '' ? '' : tags + ' '}${scenario.title}`)
  }
  process.exit(0)
}

/**
 * 专用测试会话的**缓存文件**：记住上一次用的那条，下次复用，不重复开会话。
 * 放在 tools/mobile-scenarios 下（.gitignore 掉），跑完可随手删。
 */
const TEST_SESSION_CACHE = new URL('./.test-session.json', import.meta.url)
const TEST_SESSION_ID = 'palm-e2e'

/** 读缓存的测试会话 id（不存在/损坏都当没有）。 */
async function readCachedTestSession() {
  try {
    const { readFile } = await import('node:fs/promises')
    const raw = JSON.parse(await readFile(TEST_SESSION_CACHE, 'utf8'))
    return typeof raw.host === 'string' && raw.host === BASE && typeof raw.sessionId === 'string'
      ? raw.sessionId
      : undefined
  } catch {
    return undefined
  }
}

/** 清掉缓存（归档之后调用：让下一轮重新建一条活的）。 */
async function clearCachedTestSession() {
  try {
    const { rm } = await import('node:fs/promises')
    await rm(TEST_SESSION_CACHE, { force: true })
  } catch { /* 缓存本来就没了 */ }
}

async function writeCachedTestSession(sessionId) {
  try {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(TEST_SESSION_CACHE, JSON.stringify({ host: BASE, sessionId }, null, 2), 'utf8')
  } catch { /* 缓存写不了不影响本次运行 */ }
}

/** 这条会话还在列表里吗（缓存可能已经过期：用户把它删了/归档了）。 */
async function sessionExists(sessionId) {
  const list = (await rpc('session.list', { workspaceId: WORKSPACE }))?.value?.items ?? []
  return list.some(item => (item.sessionId ?? item.id) === sessionId)
}

/**
 * 准备一条**专用测试会话**（只在 `--manual` 且需要发回合时调用）。
 *
 * 顺序：环境变量 → 缓存文件 → 新建（仅当显式 `--create-test-session`）。
 * 绝不退回用户的只读会话 —— 2026-10-31 真出过测试提示词漏进用户会话。
 */
async function ensureTestSession() {
  const explicit = process.env.PALM_TEST_SESSION
  if (explicit !== undefined && explicit !== '') return { sessionId: explicit, created: false }
  const cached = await readCachedTestSession()
  if (cached !== undefined && await sessionExists(cached)) return { sessionId: cached, created: false }
  if (!has('create-test-session')) return { sessionId: undefined, created: false }
  const created = await rpc('session.create', { workspaceId: WORKSPACE })
  const sessionId = created?.value?.sessionId ?? created?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return { sessionId: undefined, created: false }
  await writeCachedTestSession(sessionId)
  // 给新会话一个可辨识的标题前缀不好做（标题由第一条消息决定），
  // 所以测试提示词统一以「[palm-e2e]」开头 —— 列表里一眼能认出来。
  return { sessionId, created: true }
}

const only = valueOf('only', '')
const repeat = Number(valueOf('repeat', '1'))
const withManual = has('manual')
const withExperimental = has('experimental')
// 默认只跑"永不发消息"的场景：只读、可重复、不碰用户会话。
// manual 场景（会发提示词）必须 `--manual` + PALM_TEST_SESSION 才跑。
const pool = SCENARIOS.filter(scenario => {
  if (scenario.manual === true && !withManual) return false
  if (scenario.experimental === true && !withExperimental) return false
  return true
})
const picked = only === '' ? pool : SCENARIOS.filter(scenario => scenario.id === only)
if (picked.length === 0) {
  console.error(`没有这个场景: ${only}`)
  process.exit(1)
}

/** 默认挑一条已有内容的会话（跨页场景需要真实聊天页）。 */
async function pickSession() {
  const explicit = process.env.PALM_SESSION
  if (explicit !== undefined && explicit !== '') return explicit
  const list = (await rpc('session.list', { workspaceId: WORKSPACE }))?.value?.items ?? []
  const row = list.find(item => (item.sessionId ?? item.id) !== undefined)
  return row?.sessionId ?? row?.id
}

/**
 * 只读用的会话：跨页/切后台/长会话这些场景**只看不发**，用哪条都行。
 */
const sessionId = await pickSession()

/**
 * 会**发起回合**的场景（排队/慢回执/通道不可用/绿点）必须用**专用测试会话**，
 * 绝不能往用户正在聊的会话里灌提示词 —— 2026-10-31 真出过：用户在自己的
 * 会话里看到「用 bash 跑 python -c ...」「场景排队 1221」。
 *
 * 由 `PALM_TEST_SESSION` 指定；没给就不跑这几条（跳过并说明），
 * 想强行用当前会话请显式加 `--allow-real-session`。
 */
const prepared = withManual ? await ensureTestSession() : { sessionId: undefined, created: false }
const testSessionId = prepared.sessionId ?? (has('allow-real-session') ? sessionId : undefined)

/** 会话总数（用来确认场景没有偷偷新建会话）。 */
async function countSessions() {
  const list = (await rpc('session.list', { workspaceId: WORKSPACE }))?.value?.items ?? []
  return list.length
}
const sessionsBefore = await countSessions()
console.log(`宿主 ${WORKSPACE}｜只读会话 ${String(sessionId).slice(0, 20)}｜测试会话 ${testSessionId === undefined ? '（未指定：会发回合的场景将跳过）' : String(testSessionId).slice(0, 20)}｜场景 ${picked.length} 个 × ${repeat} 遍\n`)

let totalChecks = 0
const violations = []
const scenarioErrors = []
let skipped = 0

for (const scenario of picked) {
  for (let round = 1; round <= repeat; round += 1) {
    const label = repeat === 1 ? scenario.id : `${scenario.id}#${round}`
    // 会发回合的场景必须用专用测试会话；没配置就跳过（不制造假红）。
    if (scenario.needsTurn === true && testSessionId === undefined) {
      console.log(`SKIP  ${label.padEnd(28)} 需要 PALM_TEST_SESSION（避免往你的会话里发消息）`)
      skipped += 1
      continue
    }
    // 硬闸：测试会话**不许**等于只读会话（只读会话往往就是用户正在聊的那条）。
    // 2026-10-31 真出过：场景把 prompt 发进用户会话，用户直接看到我的测试提示词。
    if (scenario.needsTurn === true && testSessionId === sessionId) {
      scenarioErrors.push({ scenario: label, error: '测试会话与只读会话是同一个：拒绝发送 prompt' })
      console.log(`FAIL  ${label.padEnd(28)} 测试会话 == 只读会话，拒绝发消息`)
      continue
    }

    // 手工场景共用一条测试会话：开跑前必须等上一轮收工，否则"排队/绿点/慢回执"
    // 这些场景会带着上一条场景的余温开跑，表现为整片假红（2026-11-01 实测）。
    if (scenario.needsTurn === true && testSessionId !== undefined) {
      await waitUntilIdle(testSessionId, 180_000).catch(() => undefined)
    }
    const { browser, context } = await launch({ headed: has('headed') })
    const check = (kind, ok, detail) => {
      totalChecks += 1
      if (!ok) violations.push({ scenario: label, kind, detail })
    }
    const startedAt = Date.now()
    try {
      await scenario.run({ browser, context, check, sessionId, testSessionId, rpc })
    } catch (error) {
      scenarioErrors.push({ scenario: label, error: String(error?.message ?? error).slice(0, 200) })
    } finally {
      await browser.close()
    }
    const cost = ((Date.now() - startedAt) / 1000).toFixed(1)
    const failed = violations.filter(item => item.scenario === label).length
    // flaky 场景：失败只记录、不挡门禁（判据还没稳到可以拦发版的程度，但信号要留着）
    const status = failed === 0 ? 'PASS' : (scenario.flaky === true ? 'FLAKY' : 'FAIL')
    console.log(`${status}  ${label.padEnd(28)} ${cost}s  判据 ${failed} 条未通过`)
  }
}

console.log(`\n共 ${totalChecks} 条判据｜违规 ${violations.length} 条｜场景异常 ${scenarioErrors.length} 个｜跳过 ${skipped} 个`)
for (const item of violations.slice(0, 10)) {
  console.log('  ✗', item.scenario, item.kind, JSON.stringify(item.detail).slice(0, 140))
}
for (const item of scenarioErrors.slice(0, 5)) {
  console.log('  ! ', item.scenario, item.error)
}
// 只有"非 flaky 场景"的违规与场景异常才算门禁失败
const blocking = violations.filter(item => {
  const scenario = picked.find(candidate => item.scenario === candidate.id || item.scenario.startsWith(`${candidate.id}#`))
  return scenario?.flaky !== true
})
function check_sessions_unchanged(before, after) {
  // 允许"本次运行**自己**新建的那一条测试会话"（--create-test-session）：除此之外不许增加。
  const allowance = prepared.created ? 1 : 0
  if (after > before + allowance) {
    violations.push({ scenario: 'runner', kind: 'no-new-sessions', detail: { before, after, allowance } })
    console.log(`  ✗ runner 场景新建了会话：${before} → ${after}（本套场景不允许新建会话）`)
  } else {
    console.log(`会话总数未变（${after} 条），没有新建测试会话 ✓`)
  }
}

// 用户要求（2026-10-31）：**不要开一堆会话来测**。场景只复用同一条会话，
// 这里兜底校验：跑完会话总数不许增加。
if (prepared.created === true && prepared.sessionId !== undefined && !has('keep-test-session')) {
  // 自建的测试会话跑完就归档，别在你的会话列表里留垃圾（用户明确讨厌测试残留）。
  const archived = await rpc('workspace.archiveSession', { sessionId: prepared.sessionId })
    .then(() => true, () => false)
  // 归档了就**把缓存清掉**：归档会话收不到提示词，缓存留着只会让下一轮
  // 在一条死会话上跑，表现为"场景莫名其妙全红"（2026-11-01 实测）。
  if (archived) await clearCachedTestSession()
  console.log(archived
    ? `已归档本次新建的测试会话（${String(prepared.sessionId).slice(0, 20)}）；想留用加 --keep-test-session`
    : `测试会话归档失败（${String(prepared.sessionId).slice(0, 20)}），请手动清理`)
}

const sessionsAfter = await countSessions()
check_sessions_unchanged(sessionsBefore, sessionsAfter)

const ok = blocking.length === 0 && scenarioErrors.length === 0
console.log(ok
  ? `结论：门禁通过 ✓${violations.length === 0 ? '' : `（有 ${violations.length} 条来自 flaky 场景，仅记录）`}`
  : '结论：有场景未通过 ✗')
process.exit(ok ? 0 : 1)
