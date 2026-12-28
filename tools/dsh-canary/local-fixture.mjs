/** Require a dedicated synthetic loopback host before probing queue/pin actions. */
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export async function withFixture(dir, run) {
  const canary = realpathSync.native(dir)
  const read = name => JSON.parse(readFileSync(join(canary, name), 'utf8'))
  const fixture = read('qa-session.json')
  const host = read('palm-host.json')
  assert.equal(fixture.kind, 'palm-synthetic-v1')
  assert.equal(fixture.work, join(canary, 'qa-notes'))
  assert.ok(['0.4.0-rc.1', '0.3.0-rc.5'].includes(fixture.sdk))
  assert.equal(host.sdk, fixture.sdk)
  assert.equal(host.isolated, true, 'Restart the synthetic fixture with the isolated launcher')
  assert.ok(Number.isInteger(host.port) && host.port >= 1024 && host.port <= 65535)
  assert.equal(host.base, 'http://127.0.0.1:' + host.port)
  assert.ok(Number.isInteger(host.pid) && host.pid > 0)
  process.kill(host.pid, 0)
  process.env.PALM_CANARY_PORT = String(host.port)
  const { withCanary, base } = await import('./rpc.mjs')
  assert.equal(base, host.base)
  await withCanary(async (call, device) => {
    const { sessionId, workspaceId, shortId, otherId } = fixture
    const list = await call('session.list', { workspaceId })
    const ids = new Set(list.items.map(item => item.sessionId ?? item.id))
    assert.ok(sessionId && shortId && ids.has(sessionId) && ids.has(shortId), 'Fixture missing on this host')
    assert.ok(otherId && !ids.has(otherId), 'Cross-workspace leak')
    await run(call, { ...device, canary, fixture, sessions: list.items })
  })
}
