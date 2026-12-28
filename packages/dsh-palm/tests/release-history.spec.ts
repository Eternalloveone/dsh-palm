/** Exercise the release CLI using only a disposable local origin and a tiny build stub. */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

describe('release with previously published commits on main', () => {
  const root = mkdtempSync(join(tmpdir(), 'palm-release-test-'))
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', HUSKY: '0' }
  for (const key of Object.keys(env)) {
    if (/^(GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)|PALM_PAIR)$/i.test(key)) delete env[key]
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=qa@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=.empty-hooks', ...args],
  { cwd: root, env, encoding: 'utf8' }).trim()
  let head: string
  function invoke(...args: string[]) {
    const result = spawnSync(process.execPath, ['scripts/release.mjs', '--skip-verify', ...args], {
      cwd: root, env, encoding: 'utf8', timeout: 30000,
    })
    return { status: result.status, output: result.stdout + result.stderr }
  }
  beforeAll(() => {
    mkdirSync(join(root, 'scripts'))
    mkdirSync(join(root, 'packages/dsh-palm/lib'), { recursive: true })
    copyFileSync(new URL('../../../scripts/release.mjs', import.meta.url), join(root, 'scripts/release.mjs'))
    writeFileSync(join(root, 'CHANGELOG.md'), '## [1.1.0] - 2026-01-01\n\n- Test release\n')
    writeFileSync(join(root, 'packages/dsh-palm/package.json'), '{"version":"1.1.0"}')
    writeFileSync(join(root, 'packages/dsh-palm/lib/mobile.js'), '"1.1.0"')
    const windows = process.platform === 'win32'
    writeFileSync(join(root, windows ? 'pnpm.cmd' : 'pnpm'), windows ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH'
    env[key] = root + delimiter + (env[key] ?? '')
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', '.')
    git('add', '-A')
    git('commit', '-qm', 'v1.0.0: previous')
    git('tag', 'v1.0.0')
    git('commit', '-q', '--allow-empty', '-m', 'fix: published fix')
    git('commit', '-q', '--allow-empty', '-m', 'v1.1.0: release')
    head = git('rev-parse', 'HEAD')
  }, 30000)
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))

  it('keeps the default single commit policy', () => {
    expect(invoke('--from-head')).toMatchObject({ status: 1, output: expect.stringContaining('one commit per version') })
  }, 30000)

  it('only opts in with an exact full SHA and never rewrites history', () => {
    const flags = ['--from-head', '--preserve-history', '--expect-sha']
    const result = invoke(...flags, head)
    expect(result.output).toContain('dry run')
    expect(result.status).toBe(0)
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(git('tag', '--list')).toBe('v1.0.0')
    for (const sha of ['HEAD', head.slice(0, 10), '0'.repeat(40)]) expect(invoke(...flags, sha).status).toBe(1)
    expect(invoke('--preserve-history', '1.1.0').status).toBe(1)
    expect(invoke(...flags, head, '--apply').status).toBe(1)
    expect(git('tag', '--list')).toBe('v1.0.0')
  }, 60000)

  it('refuses an unreachable origin or a missing previous release', () => {
    const flags = ['--from-head', '--preserve-history', '--expect-sha', head]
    git('remote', 'set-url', 'origin', './missing')
    try { expect(invoke(...flags).status).toBe(1) } finally { git('remote', 'set-url', 'origin', '.') }
    git('tag', '-d', 'v1.0.0')
    try { expect(invoke(...flags).status).toBe(1) } finally { git('tag', 'v1.0.0', 'HEAD~2') }
  }, 30000)
})
