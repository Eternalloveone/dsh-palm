/** Docker 不可用时使用独立 npm 安装。每版先核对依赖，再执行与 docker-adapt-check 相同的两道检查。 */
import { spawnSync } from 'node:child_process'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export function adaptLocal(root, versions) {
  const source = join(root, 'packages', 'dsh-palm')
  if (!existsSync(join(source, 'lib', 'mobile.js'))) throw new Error('请在隔离副本先执行 pnpm build')
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), 'palm-sdk-'))
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(PALM_|DSH_)/.test(key)) delete env[key]
  const workers = process.env.PALM_TEST_WORKERS ?? '2'
  if (!/^[1-9][0-9]?$/.test(workers)) throw new Error('PALM_TEST_WORKERS must be 1..99')
  console.log('[adapt] local logs', base)
  // 先固定单份代码、测试和构建产物，避免本地编辑让后跑的 SDK 版本用上不同输入。
  const snapshot = join(base, 'snapshot')
  const pkgDir = join(snapshot, 'packages', 'dsh-palm')
  mkdirSync(pkgDir, { recursive: true })
  for (const item of ['README.md', 'tools/dep-cycles.mjs', 'tools/budget.json', 'scripts/release.mjs',
    'tools/mobile-perf/budget.json', 'tools/mobile-perf/perf-budget.mjs', 'tools/mobile-perf/input-probe.mjs',
    'tools/mobile-perf/session-selection.mjs']) {
    cpSync(join(root, item), join(snapshot, item))
  }
  for (const item of ['package.json', 'src', 'tests', 'assets', 'scripts', 'lib', 'docs', 'cordis.patch.yml', 'README.md', 'LICENSE', 'NOTICE',
    'tsconfig.json', 'tsconfig.vitest.json', 'tsdown.config.ts', 'vitest.config.ts', 'vitest.setup.ts']) {
    cpSync(join(source, item), join(pkgDir, item), { recursive: true, filter: file => basename(file) !== 'node_modules' })
  }
  const summary = []
  for (const version of versions) {
    const target = join(base, version)
    const cwd = join(target, 'packages', 'dsh-palm')
    cpSync(snapshot, target, { recursive: true })
    const run = (stage, command, args, shell = false) => {
      const file = join(base, version + '-' + stage + '.log')
      const fd = openSync(file, 'w')
      try {
        const result = spawnSync(command, args, { cwd, env, shell, windowsHide: true, stdio: ['ignore', fd, fd] })
        console.log(`[adapt] ${version} ${stage} ${result.status === 0 ? 'PASS' : 'FAIL'}`)
        if (result.error) console.error(result.error.message)
        return result.status === 0
      } finally { closeSync(fd) }
    }
    const row = { version, install: false, tsc: false, tests: false }
    summary.push(row)
    try {
      const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
      const sdk = Object.keys(pkg.devDependencies).filter(name => name.startsWith('@deepseek-ai/dsh-'))
      if (!sdk.length) throw new Error('没有找到 SDK 依赖')
      for (const name of sdk) pkg.devDependencies[name] = version
      writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg, null, 2))
      if (!run('install', 'npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--legacy-peer-deps'], process.platform === 'win32')) continue
      for (const name of sdk) {
        const installed = JSON.parse(readFileSync(join(cwd, 'node_modules', name, 'package.json'), 'utf8')).version
        if (installed !== version) throw new Error(`${name} expected ${version}, got ${installed}`)
      }
      row.install = true
      row.tsc = run('tsc', process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--noEmit', '--composite', 'false'])
      row.tests = run('tests', process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=' + workers, '--reporter=default'])
    } catch (error) {
      console.error(`[adapt] ${version}: ${error.message}`)
    } finally {
      writeFileSync(join(base, 'summary.json'), JSON.stringify(summary, null, 2))
      // 只回收本轮创建、实际路径仍在临时根内的完整成功副本。失败时留现场。
      if (row.tsc && row.tests && dirname(realpathSync.native(target)) === base) rmSync(target, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  return summary.every(row => row.tsc && row.tests)
}
