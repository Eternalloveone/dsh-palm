/** Start DSH for an isolated test. DSH_HOME alone still inherits provider keys. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { join, resolve } from 'node:path'

export function fixtureEnvironment(root, mode, inherited = process.env) {
  const home = join(root, 'home')
  const env = {
    DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), HOME: root, USERPROFILE: root,
    TEMP: root, TMP: root, NO_COLOR: '1', CI: '1',
  }
  const keep = ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']
  // Only the package installer needs the package manager's cache and lockfile setting.
  if (mode === 'install') keep.push('LOCALAPPDATA', 'PNPM_HOME', 'pnpm_config_frozen_lockfile')
  for (const key of keep) if (inherited[key]) env[key] = inherited[key]
  return env
}

async function main([mode, directory, address, port, ...extra]) {
  assert.ok(!extra.length && (mode === 'install' || mode === 'web'))
  const root = realpathSync.native(directory)
  const home = join(root, 'home')
  assert.equal(realpathSync.native(home), home)
  const metadata = JSON.parse(readFileSync(join(root, 'qa-session.json'), 'utf8'))
  assert.ok(metadata.sessionId && metadata.workspaceId)
  const bin = join(resolve(directory), 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  const options = { env: fixtureEnvironment(root, mode), cwd: root, windowsHide: true }
  if (mode === 'install') {
    const result = spawnSync(process.execPath, [bin, 'plugin', '--profile', 'web', 'install'],
      { ...options, stdio: 'inherit' })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
    return
  }
  assert.equal(metadata.kind, 'palm-synthetic-v1')
  assert.equal(metadata.work, join(root, 'qa-notes'))
  assert.equal(metadata.sdk, JSON.parse(readFileSync(join(root, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version)
  assert.ok(isIPv4(address) && address !== '0.0.0.0' && /^\d+$/.test(port) && +port >= 1024 && +port <= 65535)
  const args = ['--require', join(import.meta.dirname, 'local-only.cjs'), bin, 'web']
  if (address === '127.0.0.1') args.push('--patch', join(root, 'palm-loopback.yml'))
  args.push('--port', port, '--host', address, '--trusted-host', address + ':' + port, '--no-open')
  const out = openSync(join(root, 'canary.out.log'), 'w')
  const err = openSync(join(root, 'canary.err.log'), 'w')
  try {
    const child = spawn(process.execPath, args, { ...options, detached: true, stdio: ['ignore', out, err] })
    await once(child, 'spawn')
    child.unref()
    console.log(child.pid)
  } finally {
    closeSync(out)
    closeSync(err)
  }
}

if (import.meta.main) await main(process.argv.slice(2))
