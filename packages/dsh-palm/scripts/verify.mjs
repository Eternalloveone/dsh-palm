#!/usr/bin/env node
/**
 * Local CI mirror for dsh-palm.
 *
 * Runs the same gates as .github/workflows/ci.yml (the `check` and
 * `release-preflight` jobs) on this machine, so a red gate is never
 * discovered for the first time on the runner. Two profiles:
 *
 *   --profile ci    (default) install, build, coverage, typecheck, audit,
 *                   hygiene, pack, commitlint — mirrors both CI jobs
 *   --profile push  hygiene, tests, commitlint — the pre-push gate
 *
 * The test steps strip the proxy environment variables: the suite asserts
 * that a proxy is honoured only when the code is told about it, so a proxy
 * exported in the shell must not leak in (that is how a release push was
 * blocked once).
 *
 * Zero dependencies (node builtins only) and no DSH imports, so it survives
 * DSH upgrades and runs on Windows and Linux alike.
 *
 *   pnpm verify                       # full CI mirror
 *   pnpm verify --profile push        # what the pre-push hook runs
 *   pnpm verify --profile release --strict   # 完整发布检查，任何必跑项缺失即失败
 *   pnpm verify --only hygiene,pack   # ad-hoc subset
 *   pnpm verify --skip coverage,audit
 *   pnpm verify --message "v1.3.3: release dsh-palm (...)"
 *   pnpm verify --hygiene-rev HEAD    # scan a commit instead of the work tree
 *   pnpm verify --report <path>       # also write a dsh-palm.lifecycle/1 report
 *   pnpm verify --list
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const rootDir = resolve(packageDir, '..', '..')

/** A proxy exported in the shell must not reach the test suite. */
const PROXY_VARS = [
  'DSH_PALM_PUSH_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
]

/** Same excludes the CI hygiene scan and the pre-push hook use. */
const HYGIENE_EXCLUDES = [
  // docs/ 不是发布产物（npm 包里只有 lib/assets），里面是归档审计、设计稿 demo、
  // 进度记录 —— 它们的**内容**就是当时的现场（真实 IP、本机路径、项目代号）。
  // 2026-11-16 真跑一次才发现：光 docs 就几十处命中；文档脱敏归脱敏，不该让
  // 发布门禁在这里永远红（CI 用同一份 excludes）。
  'docs/**',
  'pnpm-lock.yaml',
  '.gitleaks.toml',
  '.github/workflows/ci.yml',
  'scripts/hooks/pre-push',
]

const PROFILES = {
  ci: ['install', 'build', 'coverage', 'typecheck', 'budget', 'contract', 'fixtures', 'audit', 'hygiene', 'adr', 'secrets', 'pack', 'commitlint'],
  push: ['hygiene', 'adr', 'secrets', 'budget', 'contract', 'fixtures', 'tests', 'commitlint'],
  // 验收会新建并归档临时会话，请使用隔离宿主。--strict 下缺少必跑项则失败。
  release: [
    'install', 'build', 'coverage', 'typecheck', 'budget', 'contract', 'fixtures', 'audit', 'hygiene', 'adr', 'secrets', 'pack', 'commitlint',
    'browser',
    'render', 'stress', 'acceptance',
    // 性能预算与视觉回归（前者管"顺不顺"，后者管"看着对不对"）
    'perf', 'visual',
    // 2026-12-15 退役：model / scenarios / manual 是按 11-08 前「首页 + 会话列表 + 运行中」
    // 旧五屏架构写的用户旅程场景。旧入口已删，实测 22 条判据红、首页/列表量到 0 行，
    // 其余验收用 tools/mobile-verify，另按设备 SOP 做实体手机验证。
  ],
}

const STEPS = {
  install: {
    title: 'install (frozen lockfile)',
    run: () => run('pnpm install --frozen-lockfile', rootDir),
  },
  build: {
    title: 'build',
    run: () => run('pnpm build', packageDir),
  },
  coverage: {
    title: 'coverage gate (CI thresholds)',
    run: () => run('pnpm vitest run --coverage' + workerFlag(), packageDir, { cleanEnv: true }),
  },
  tests: {
    title: 'tests',
    run: () => run('pnpm test' + workerFlag(), packageDir, { cleanEnv: true }),
  },
  browser: {
    title: 'production PWA (HTTP, SSE, offline, pairing)',
    run: () => run('pnpm vitest run --maxWorkers=1 tests/mobile-browser.spec.ts', packageDir, { browser: true }),
  },
  typecheck: {
    title: 'typecheck',
    run: () => run('pnpm typecheck', packageDir),
  },
  budget: {
    // 行数棘轮（tools/budget.json）：2026-11-11 前它只活在一个从不失败的
    // PowerShell 脚本里，12 项超限没人拦。现在进 ci/push/release 三条链路。
    title: 'line budgets (tools/budget.json)',
    run: () => run('node tools/check-budget.mjs', rootDir),
  },
  contract: {
    // 渲染契约棘轮（docs/RENDER-ARCHITECTURE.md §4）：几何写点、散落布局读、
    // CSS 层数与 px 字面量、ChatView 行数/effect 数。只降不升，越界即红。
    // 纯静态分析，不需要宿主，所以放在 budget 后面（同一条链路）。
    title: 'render contracts (static)',
    run: () => run('node tools/render-contract/check.mjs', rootDir),
  },
  fixtures: {
    title: 'canary, pairing and replay checks',
    run: () => run('node --test tools/dsh-canary/fixtures.test.mjs tools/dsh-canary/rpc.test.mjs tools/mobile-perf/replay.test.mjs tools/mobile-render-audit/session-sample.test.mjs', rootDir, { cleanEnv: true }),
  },
  audit: {
    title: 'audit (production deps)',
    run: () => run('pnpm audit --prod', rootDir),
  },
  hygiene: {
    title: 'repo hygiene scan',
    run: hygieneScan,
  },
  adr: {
    // ADR 三段式与索引一致性。原来只活在 tools/health-check.mjs 里，而那个
    // 脚本没有任何调用方（verify / CI / npm scripts 都不跑），等于没这道门。
    // 2026-11-16 收编进来，health-check 同时删除。
    title: 'ADR format + index',
    run: adrScan,
  },
  secrets: {
    // CI 的 release-preflight 用 gitleaks 扫密钥，本地原来没有这一步 ——
    // 于是「本地全绿、push 上去 CI 红」是必然盲区（2026-10-29 真撞过一次：
    // 一个「名字带 KEY 的 localStorage 常量」被 generic-api-key 判成密钥）。
    title: 'secret scan (gitleaks / builtin)',
    run: () => run('node scripts/secrets-scan.mjs', packageDir),
  },
  pack: {
    title: 'package content + entries',
    run: packCheck,
  },
  commitlint: {
    title: 'commitlint',
    run: commitlint,
  },
  scenarios: {
    /**
     * 用户旅程级场景压测（跨页往返 / 排队 / 慢回执 / 恢复 / 切后台 / 长会话 / 绿点）。
     *
     * 为什么放在这里：这一整周的疑难杂症（过程条消失、交付卡提前出现、卡片被改写、
     * 灰点不变绿、假失败）**没有一个是单次操作断言能抓到的**，全靠真机反复进出撞出来。
     * 场景集就是把这些旅程固化成可重跑的门禁。
     *
     * 依赖一台在跑的宿主；不在就跳过（返回 true + 明确原因），不制造假红。
     */
    title: 'mobile scenarios (user journeys)',
    run: () => {
      const base = process.env.PALM_BASE ?? 'http://127.0.0.1:3080'
      const env = process.env.PALM_SESSION === undefined || process.env.PALM_SESSION === ''
        ? { ...process.env, PALM_SESSION: pickAnySession(base) }
        : process.env
      return run('node tools/mobile-scenarios/run.mjs', rootDir, { env, paired: true })
    },
  },
  model: {
    /**
     * 测试模型的**登记一致性**：每个场景必须在 `tools/mobile-scenarios/model.mjs`
     * 里声明它守哪几格（旅程 × 不变式）。没登记、或登记了不存在的场景，这一步就红。
     *
     * 为什么值得单独一步：新加的场景最容易"写完就跑"，没人回头看它到底补了哪一格；
     * 这一步把"这场景守什么"变成门禁的一部分，缺口才可能被算出来。
     *
     * 注意这里**不卡 --strict**：还有没覆盖的必守格是已知状态，
     * 用 `node tools/mobile-scenarios/coverage.mjs --strict` 单独看缺口清单。
     */
    title: 'mobile test model (journeys × invariants registry)',
    run: () => run('node tools/mobile-scenarios/coverage.mjs', rootDir),
  },
  manual: {
    /**
     * 会**发消息**的用户旅程（排队连点 / 慢回执 / 离线补齐 / 绿点 / 审批 /
     * 命令卡 / 附件 / 子代理 / 输入法组合态）。
     *
     * 怎么做到"可重复又不污染用户会话"：runner 自己建一条专用测试会话
     * （提示词带 `[palm-e2e]` 前缀），跑完自动归档并清掉缓存 —— 你的会话列表里
     * 不会多出一条死会话（2026-11-01 实测：归档后不清缓存，下一轮会在死会话上跑，
     * 表现为整片假红）。
     *
     * 依赖在跑的宿主；不在就跳过。
     */
    title: 'mobile scenarios (manual · dedicated session)',
    run: () => run('node tools/mobile-scenarios/run.mjs --manual --create-test-session', rootDir, { paired: true }),
  },
  render: {
    /**
     * 逐页渲染审计（首页/列表/聊天/运行中/设置）：
     * 首帧完整率、行数回退、重复 key、离底。
     */
    title: 'mobile render audit (4 screens)',
    run: () => run('node tools/mobile-render-audit/run.mjs', rootDir, { paired: true }),
  },
  perf: {
    /**
     * 性能基线：首屏 / 滚动帧率 / 输入延迟。
     *
     * 其它判据都只管"有没有、对不对"，这一条管"顺不顺"。预算写死在
     * tools/mobile-perf/budget.json；超了就红（实测值 1601ms / 59fps / 13ms）。
     */
    title: 'mobile perf baseline (first paint / fps / input)',
    run: () => run('node tools/mobile-perf/run.mjs', rootDir, { paired: true }),
  },
  visual: {
    /**
     * 五个界面与已提交的基线逐像素比较。确认视觉改动符合预期后才运行 --update。
     */
    title: 'mobile visual regression (5 surfaces)',
    run: () => run('node tools/mobile-visual/run.mjs', rootDir, { paired: true }),
  },
  stress: {
    title: 'read-only stress (entry, process cards, switching)',
    run: () => run('node tools/mobile-render-audit/stress-entry.mjs --idle', rootDir, { paired: true })
      && run('node tools/mobile-render-audit/stress-proc.mjs --idle', rootDir, { paired: true }),
  },
  acceptance: {
    title: 'mobile acceptance SOP',
    run: () => run('node tools/mobile-verify/run.mjs', rootDir, { paired: true }),
  },
}

/** 检查配对后的只读 RPC，不能只看端口或首页。凭据不出现在命令行或报告。 */
function blockedReason(id) {
  if (id === 'browser' && !process.env.PALM_PLAYWRIGHT?.trim()) return '需要 PALM_PLAYWRIGHT'
  if (!PAIRED.has(id)) return ''
  if (!process.env.PALM_PAIR?.trim()) return '需要 PALM_PAIR'
  const probe = spawnSync(process.execPath, ['-e', `
    const base = process.env.PALM_BASE ?? 'http://127.0.0.1:3080'
    fetch(base + '/m/', { redirect: 'error' }).then(async home => {
      if (!home.ok) process.exit(2)
      const res = await fetch(base + '/m/api/session.list', {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', cookie: 'dsh_pair=' + process.env.PALM_PAIR },
        body: JSON.stringify({ type: 'client-request', rpcId: 'probe', method: 'session.list', payload: {} }),
      })
      if (!res.ok) process.exit(3)
      const body = await res.json()
      process.exit(body?.result?.ok === true && Array.isArray(body.result.value?.items) ? 0 : 3)
    }).catch(() => process.exit(2))
  `], { encoding: 'utf8', timeout: 12_000 })
  return probe.status === 0 ? '' : probe.status === 3 ? '配对或会话列表不可用' : '宿主不可达'
}

function workerFlag() {
  const workers = process.env.PALM_TEST_WORKERS
  if (!workers) return ''
  if (!/^[1-9][0-9]?$/.test(workers)) throw new Error('PALM_TEST_WORKERS must be 1..99')
  return ' --maxWorkers=' + workers
}

/** 挑一条"内容最多"的会话给场景用；挑不到就空着（场景自己会跳过）。 */
function pickAnySession(base) {
  const probe = spawnSync(process.execPath, ['-e', `
    fetch(${JSON.stringify(base)} + '/m/api/session.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'dsh_pair=' + (process.env.PALM_PAIR ?? '') },
      body: JSON.stringify({ type: 'client-request', rpcId: 'pick', method: 'session.list', payload: {} }),
    }).then(r => r.json()).then(body => {
      const items = body?.result?.value?.items ?? []
      // 挑**轮数最多**的那条：跨页/长会话场景要一条有内容的真实会话；
      // 取"最新"会拿到刚建的 scratch 空会话，判据全是空跑（实测假失败 3 条）。
      const sorted = [...items].sort((a, b) => (b.turns ?? 0) - (a.turns ?? 0))
      const best = sorted[0]
      process.stdout.write(String(best?.sessionId ?? best?.id ?? ''))
      process.exit(0)
    }).catch(() => process.exit(1))
  `], { encoding: 'utf8', timeout: 15000 })
  return probe.status === 0 ? probe.stdout.trim() : ''
}

const options = parseArgs(process.argv.slice(2))

if (options.help) {
  process.stdout.write(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#![^\n]*\n/, ''))
  process.exit(0)
}

if (options.list) {
  for (const [name, steps] of Object.entries(PROFILES)) {
    process.stdout.write(`profile ${name}: ${steps.join(', ')}\n`)
  }
  process.exit(0)
}

const PAIRED = new Set(['render', 'stress', 'acceptance', 'perf', 'visual', 'scenarios', 'manual'])
if (options.strict && (options.allowMissingRegex || (options.profile === 'release' && (options.only || options.skip.length)))) {
  process.stderr.write('[verify] strict release requires all steps and repository checks\n')
  process.exit(2)
}

const selected = selectSteps(options)
const started = Date.now()
const results = []

process.stdout.write(`[verify] ${selected.length} steps in ${rootDir}\n`)

for (const id of selected) {
  const step = STEPS[id]
  const stepStarted = Date.now()
  const reason = blockedReason(id)
  if (reason) {
    process.stdout.write(`\n[verify] ${step.title}\n[verify] SKIP ${reason}\n`)
    results.push({ id, title: step.title, ok: !options.strict, skipped: true, detail: reason, ms: Date.now() - stepStarted })
    if (options.strict && options.failFast) break
    continue
  }
  process.stdout.write(`\n[verify] ${step.title}\n`)
  let ok = false
  try {
    ok = step.run() !== false
  } catch (error) {
    process.stderr.write(`[verify] ${step.title} threw: ${error?.message ?? error}\n`)
    ok = false
  }
  results.push({ id, title: step.title, ok, ms: Date.now() - stepStarted })
  if (!ok && options.failFast) break
}

const failed = results.filter((r) => !r.ok)
const skipped = results.filter(r => r.skipped).length
const passed = results.filter(r => r.ok && !r.skipped).length
const total = ((Date.now() - started) / 1000).toFixed(1)

// Strictly additive: without --report nothing below runs, and a report write
// failure is a warning only — it must never change the gate's verdict.
if (options.report && !writeReport(options.report) && options.strict) process.exit(1)

process.stdout.write('\n[verify] summary\n')
for (const r of results) {
  process.stdout.write(`  ${r.skipped ? 'SKIP' : r.ok ? 'PASS' : 'FAIL'}  ${r.title.padEnd(32)} ${(r.ms / 1000).toFixed(1)}s\n`)
}
if (failed.length > 0) {
  process.stderr.write(`[verify] FAIL - ${passed}/${selected.length} steps passed in ${total}s; failed: ${failed.map((f) => f.title).join(', ')}\n`)
  process.exit(1)
}
process.stdout.write(`[verify] ${skipped ? 'INCOMPLETE' : 'PASS'} - ${passed}/${selected.length} steps in ${total}s, skipped ${skipped}\n`)

/**
 * Write the lifecycle report consumed by the user-level `palm` orchestrator
 * (docs/lifecycle/2026-09-12-dsh-palm-lifecycle-design.md §7). The report is
 * self-describing (`context.known` / `context.selected`) so the consumer can
 * detect gate drift instead of silently trusting an outdated mapping.
 *
 * In strict mode a requested report is part of verification.
 */
function writeReport(path) {
  const checks = results.map(r => ({ id: r.id, status: r.skipped ? 'skip' : r.ok ? 'pass' : 'fail', ms: r.ms, detail: r.detail ?? '' }))
  for (const id of selected) {
    if (!results.some((r) => r.id === id)) {
      checks.push({ id, status: 'skip', ms: 0, detail: 'not run (fail-fast)' })
    }
  }
  const dshSettings = readJson(join(packageDir, 'node_modules', '@deepseek-ai', 'dsh-settings', 'package.json'))
    ?? readJson(join(rootDir, 'node_modules', '@deepseek-ai', 'dsh-settings', 'package.json'))
  const report = {
    schema: 'dsh-palm.lifecycle/1',
    stage: 'verify',
    ok: failed.length === 0,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    context: {
      pluginVersion: readJson(join(packageDir, 'package.json'))?.version ?? null,
      dshVersion: dshSettings?.version ?? null,
      branch: git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || null,
      commit: git(['rev-parse', '--short', 'HEAD']).stdout || null,
      bundleHash: hashFile(join(packageDir, 'lib', 'mobile.js')),
      profile: options.profile,
      strict: options.strict,
      complete: !skipped && results.length === selected.length,
      selected,
      known: Object.keys(STEPS),
    },
    checks,
    artifacts: [{ kind: 'json', path }],
    next: failed.length === 0 ? [] : [`failed: ${failed.map((f) => f.title).join(', ')}`],
  }
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    process.stdout.write(`[verify] report: ${path}\n`)
    return true
  } catch (error) {
    process.stderr.write(`[verify] could not write --report to ${path}: ${error?.message ?? error}\n`)
    return false
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function hashFile(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 8)
  } catch {
    return null
  }
}

function parseArgs(argv) {
  const parsed = { strict: false, profile: 'ci', only: null, skip: [], message: null, hygieneRev: null, allowMissingRegex: false, failFast: true, help: false, list: false, report: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, null]
    const value = inline ?? argv[i + 1]
    switch (flag) {
      case '--profile': parsed.profile = value; if (inline === null) i += 1; break
      case '--only':
      case '--skip': {
        // Collect every following non-flag argument as well as the inline
        // value: `--only a,b` and `--only a b` both work, which matters
        // because PowerShell turns an unquoted `a,b` into two arguments.
        const values = inline !== null ? [inline] : []
        if (inline === null) {
          while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
            values.push(argv[i + 1])
            i += 1
          }
        }
        const list = values.flatMap(split)
        if (flag === '--only') parsed.only = list
        else parsed.skip = list
        break
      }
      case '--message': parsed.message = value; if (inline === null) i += 1; break
      case '--hygiene-rev': parsed.hygieneRev = value; if (inline === null) i += 1; break
      case '--report': parsed.report = value; if (inline === null) i += 1; break
      case '--strict': parsed.strict = true; break
      case '--allow-missing-regex': parsed.allowMissingRegex = true; break
      case '--no-fail-fast': parsed.failFast = false; break
      case '--list': parsed.list = true; break
      case '--help': case '-h': parsed.help = true; break
      default:
        process.stderr.write(`[verify] unknown option: ${arg}\n`)
        process.exit(2)
    }
  }
  return parsed
}

function split(value) {
  return String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

function selectSteps({ profile, only, skip }) {
  if (!PROFILES[profile]) {
    process.stderr.write(`[verify] unknown profile "${profile}" (known: ${Object.keys(PROFILES).join(', ')})\n`)
    process.exit(2)
  }
  let ids = only ?? PROFILES[profile]
  const unknown = ids.filter((id) => !STEPS[id])
  if (unknown.length > 0) {
    process.stderr.write(`[verify] unknown step(s): ${unknown.join(', ')} (known: ${Object.keys(STEPS).join(', ')})\n`)
    process.exit(2)
  }
  ids = ids.filter((id) => !skip.includes(id))
  if (ids.length === 0) {
    process.stderr.write('[verify] nothing to run\n')
    process.exit(2)
  }
  return ids
}

function run(command, cwd, { cleanEnv = false, browser = false, paired = false, env: inherited = process.env } = {}) {
  const env = { ...inherited }
  if (cleanEnv) {
    for (const name of PROXY_VARS) delete env[name]
    // 浏览器单独验收，避免覆盖率采集与布局计时互相影响。
    if (selected.includes('browser')) delete env.PALM_PLAYWRIGHT
  }
  if (!paired) delete env.PALM_PAIR
  if (browser && env.PALM_PLAYWRIGHT?.startsWith('file:')) env.PALM_PLAYWRIGHT = fileURLToPath(env.PALM_PLAYWRIGHT)
  if (options.strict) env.PALM_VERIFY_STRICT = '1'
  const result = spawnSync(command, { cwd, shell: true, stdio: 'inherit', env })
  if (result.error) {
    process.stderr.write(`[verify] could not run "${command}": ${result.error.message}\n`)
    return false
  }
  return result.status === 0
}

/** git with captured output; never throws. */
function git(args, { cwd = rootDir } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { status: result.status, stdout: (result.stdout ?? '').trim() }
}

/**
 * Repo hygiene scan — the same pattern list CI injects as REAL_IDS_REGEX,
 * read from ~/.dsh/repo-guard.regex (or DSH_PALM_GUARD_REGEX) so the real
 * identifiers never enter the tree. Default target is the working tree
 * (release gate: catches files that are not committed yet); --hygiene-rev
 * scans a commit instead, which is what a pre-push gate wants. Unlike the
 * pre-push hook this is strict by default: a missing pattern list is a
 * release-blocking gap, not a warning.
 */
/** ADR 三段式 + 索引一致性（从 tools/health-check.mjs 收编，那个脚本没人调用）。 */
function adrScan() {
  const dir = join(rootDir, 'docs', 'adr')
  if (!existsSync(dir)) return true
  const files = readdirSync(dir).filter(name => /^\d{4}-.*\.md$/.test(name))
  if (files.length === 0) return true
  for (const file of files) {
    const text = readFileSync(join(dir, file), 'utf8')
    for (const section of ['## 背景', '## 决定', '## 代价']) {
      if (!text.includes(section)) {
        process.stderr.write(`[verify] ${file} 缺 ${section} 段（只写好处的不叫决策）\n`)
        return false
      }
    }
    if (!/状态\*\*：(提议|已接受|已废弃|被 \d{4} 取代)/.test(text)) {
      process.stderr.write(`[verify] ${file} 的状态行不合规\n`)
      return false
    }
  }
  const index = readFileSync(join(dir, 'README.md'), 'utf8')
  const missing = files.map(name => name.slice(0, 4)).filter(prefix => !index.includes(prefix))
  if (missing.length > 0) {
    process.stderr.write(`[verify] ADR README 索引缺：${missing.join(', ')}\n`)
    return false
  }
  return true
}

function hygieneScan() {
  const pattern = guardPattern()
  if (pattern === null) {
    process.stderr.write('[verify] no hygiene pattern list: set DSH_PALM_GUARD_REGEX or create ~/.dsh/repo-guard.regex\n')
    if (options.allowMissingRegex) {
      process.stderr.write('[verify] --allow-missing-regex: continuing without the hygiene scan\n')
      return true
    }
    process.stderr.write('[verify] CI scans with the REAL_IDS_REGEX secret; refusing to pass silently\n')
    return false
  }
  // `-e` and options before the pattern: without it git consumes the first
  // non-option argument as the pattern and then reads anything after it as a
  // revision ("fatal: unable to resolve revision: --untracked").
  const args = ['grep']
  if (!options.hygieneRev) args.push('--untracked')
  args.push('-n', '-i', '-E', '-e', pattern)
  if (options.hygieneRev) args.push(options.hygieneRev)
  args.push('--', '.')
  for (const exclude of HYGIENE_EXCLUDES) args.push(`:(exclude)${exclude}`)
  const result = spawnSync('git', args, { cwd: rootDir, stdio: 'inherit' })
  if (result.status === 0) {
    process.stderr.write('[verify] hygiene scan found leaked local paths or IPs (above)\n')
    return false
  }
  if (result.status === 1) return true
  process.stderr.write(`[verify] hygiene scan could not run (git grep exit ${result.status})\n`)
  return false
}

function guardPattern() {
  const fromEnv = process.env.DSH_PALM_GUARD_REGEX
  if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim()
  const file = join(homedir(), '.dsh', 'repo-guard.regex')
  if (!existsSync(file)) return null
  const pattern = readFileSync(file, 'utf8').trim()
  return pattern === '' ? null : pattern
}

/**
 * `npm pack --dry-run --json` plus the two checks the release convention
 * adds on top of CI's bare dry run: no test files in the tarball, and every
 * main/types/exports target actually present in the file list.
 */
function packCheck() {
  const result = spawnSync('npm pack --dry-run --json', { cwd: packageDir, shell: true, encoding: 'utf8' })
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? '[verify] npm pack --dry-run failed\n')
    return false
  }
  let info
  try {
    info = JSON.parse(result.stdout)[0]
  } catch {
    process.stderr.write('[verify] could not parse `npm pack --dry-run --json` output\n')
    return false
  }
  const files = (info.files ?? []).map((f) => f.path)
  const tests = files.filter((p) => /\.(test|spec)\.(ts|tsx|js|mjs|cjs|d\.ts)$/.test(p))
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  const targets = entryTargets(pkg)
  const missing = targets.filter((t) => !files.includes(t))
  // Entry targets are only meaningful once something was built. A job that
  // packs the source tree alone (no install, no build) has no lib/ to resolve
  // against, and demanding one there fails for the wrong reason.
  const built = existsSync(join(packageDir, 'lib', 'mobile.js'))
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`
  process.stdout.write(`[verify] ${info.filename}: ${files.length} files, ${kb(info.size)} packed, ${kb(info.unpackedSize)} unpacked\n`)
  process.stdout.write(`[verify] entries: ${targets.length} targets, ${missing.length} missing${built ? '' : ' (not built here)'}\n`)
  if (tests.length > 0) {
    process.stderr.write(`[verify] test files leaked into the package: ${tests.slice(0, 5).join(', ')}\n`)
    return false
  }
  if (missing.length > 0 && !built) {
    process.stdout.write('[verify] lib/ is not built here - skipping the entry-target check (the local gate builds first)\n')
    return true
  }
  if (missing.length > 0) {
    process.stderr.write(`[verify] entry targets missing from the package: ${missing.join(', ')}\n`)
    return false
  }
  return true
}

/** main, types and every non-wildcard exports target, normalised to pack paths. */
function entryTargets(pkg) {
  const values = [pkg.main, pkg.types]
  for (const value of Object.values(pkg.exports ?? {})) {
    if (typeof value === 'string') values.push(value)
    else if (value && typeof value === 'object') values.push(...Object.values(value))
  }
  return [...new Set(values.filter((v) => typeof v === 'string' && v !== '' && !v.includes('*')).map((v) => v.replace(/^\.\//, '')))]
}

/**
 * Lint an explicit message (--message) or, like CI and the hook, every commit
 * this push would carry. A release commit is exempt via commitlint.config.mjs.
 */
function commitlint() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-palm-lint-'))
  try {
    if (options.message !== null) {
      const file = join(dir, 'message.txt')
      // LF only, no BOM: commitlint reads the header verbatim.
      writeFileSync(file, `${options.message}\n`)
      process.stdout.write(`[verify] linting the supplied message\n`)
      return run(`npx --prefix "${rootDir}" commitlint --edit "${file}"`, rootDir)
    }
    const hasOriginMain = git(['rev-parse', '--verify', 'origin/main']).status === 0
    // A depth-1 checkout (pull_request default) has neither `origin/main` nor
    // a parent commit: `HEAD~1..HEAD` would fail with "unknown revision".
    // Fall back to linting just HEAD's message instead of failing the gate.
    const hasParent = git(['rev-parse', '--verify', '--quiet', 'HEAD~1']).status === 0
    if (!hasOriginMain && !hasParent) {
      const head = git(['log', '-1', '--format=%B', 'HEAD'])
      if (head.status !== 0) {
        process.stdout.write('[verify] no origin/main or parent commit - skipping commitlint\n')
        return !options.strict
      }
      const file = join(dir, 'message.txt')
      writeFileSync(file, `${head.stdout}\n`)
      process.stdout.write('[verify] shallow checkout: linting HEAD message only\n')
      return run(`npx --prefix "${rootDir}" commitlint --edit "${file}"`, rootDir)
    }
    const base = hasOriginMain ? 'origin/main' : 'HEAD~1'
    const range = git(['rev-list', '--count', `${base}..HEAD`])
    if (range.status === 0 && range.stdout === '0') {
      if (options.strict) {
        const head = git(['log', '-1', '--format=%B', 'HEAD'])
        if (head.status !== 0) return false
        const file = join(dir, 'message.txt')
        writeFileSync(file, head.stdout)
        return run(`npx --prefix "${rootDir}" commitlint --edit "${file}"`, rootDir)
      }
      process.stdout.write(`[verify] no commits in ${base}..HEAD - nothing to lint\n`)
      return true
    }
    process.stdout.write(`[verify] linting ${base}..HEAD\n`)
    return run(`npx --prefix "${rootDir}" commitlint --from ${base} --to HEAD`, rootDir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
