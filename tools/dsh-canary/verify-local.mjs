/** Run a strict check against this directory's loopback fixture with a short-lived device. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withFixture } from './local-fixture.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const [dir, mode = 'runtime', expectedSha] = process.argv.slice(2)
const dryRun = mode === 'dry-run'
const profiles = {
  runtime: ['--only', 'render,stress,acceptance,perf,visual'],
  release: ['--profile', 'release'],
  visual: ['--only', 'visual'],
  acceptance: ['--only', 'acceptance'],
}
assert.ok(dir && (dryRun
  ? process.argv.length === 5 && /^[0-9a-f]{40}$/.test(expectedSha)
  : Object.hasOwn(profiles, mode) && process.argv.length <= 4),
'Usage: node tools/dsh-canary/verify-local.mjs <canary> [runtime|release|visual|acceptance|dry-run <commit>]')

await withFixture(dir, async (call, { base, deviceId, canary, fixture }) => {
  const { sessionId, workspaceId } = fixture
  const children = await call('subagent.list', { parentSessionId: sessionId })
  const child = children.entries.find(row => row.kind === 'child')
  assert.ok(child?.id && child.mode)
  const history = await call('session.history', {
    sessionId: child.id, child: { parentSessionId: sessionId, mode: child.mode }, maxMessages: 60,
  })
  assert.ok(!history.stale && JSON.stringify(history.events).includes(fixture.childText), 'Child output missing')
  const env = {
    ...process.env, DSH_HOME: join(canary, 'home'), DSH_AGENTS_HOME: join(canary, 'home/agents'),
    PALM_BASE: base, PALM_SESSION: sessionId, PALM_WORKSPACE: workspaceId, PALM_PAIR: deviceId,
    PALM_VISUAL_COMPOSER: fixture.composerId, PALM_VISUAL_ARTIFACTS: fixture.artifactsId,
    PALM_SUBAGENT_EXPECT: fixture.childText,
    PALM_TEST_WORKERS: process.env.PALM_TEST_WORKERS ?? '2',
  }
  // No user-supplied extra flags can reach the release command.
  const args = dryRun
    ? ['scripts/release.mjs', '--from-head', '--preserve-history', '--expect-sha', expectedSha]
    : ['packages/dsh-palm/scripts/verify.mjs', ...profiles[mode],
      '--strict', '--no-fail-fast', '--report', join(canary, 'verify-' + mode + '.json')]
  const result = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true })
  process.exitCode = await new Promise((resolve, reject) => {
    result.once('error', reject)
    result.once('close', code => resolve(code ?? 1))
  })
})
