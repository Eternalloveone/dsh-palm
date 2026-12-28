/** Assert the 0.3/0.4 contract on fixtures.mjs data. Never submit a prompt. */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { workspaceOwners } from '../../packages/dsh-palm/src/workspace-ownership.ts'
import { withFixture } from './local-fixture.mjs'

// Before membership took precedence we chose the first longest primary path.
function compareOwners(entries, sessions) {
  const key = path => (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const previous = entries.filter(w => w.workspaceId && key(w.path))
    .sort((a, b) => key(b.path).length - key(a.path).length)
  const { owner } = workspaceOwners(entries)
  let differences = 0
  for (const session of sessions) {
    const cwd = key(session.cwd)
    const old = previous.find(w => key(w.path) === cwd || cwd.startsWith(key(w.path) + '/'))
    const actual = owner(session)
    if (old?.workspaceId !== actual) differences++
    assert.ok(actual === session.expected, 'Unexpected workspace membership')
  }
  // Only emit counts, never paths, identifiers, search snippets or session text.
  console.log('workspace comparison', { total: sessions.length, differences })
  return differences
}

async function searchChecks(call, qa, modern) {
  const { sessionId, otherId } = qa
  // The first boot schedules an asynchronous history scan. Bound the wait and
  // check only completion here. The assertions below independently check hits.
  const deadline = Date.now() + 20_000
  while ((await call('mobile.search', { query: '跨工作区任务', offset: 0 })).partial) {
    assert.ok(Date.now() < deadline, 'Local index remains incomplete')
    await delay(250)
  }
  for (const [query, globalCount, localCount, exactCount] of [
    ['跨工作区任务', 1, 1, 0],
    ['离线回归清单', 1, 1, 1],
    ['检查第 139 组', 1, 1, 1],
    ['读取本地检查记录', modern ? 2 : 0, 0, 0],
    ['fixture-tool', 0, 0, 0],
    ['列表与历史', 0, 0, 0],
    ['待发队列', 4, 4, 139],
    [qa.childText, 0, 0, 0],
  ]) {
    let sdk = await call('session.search', { query })
    let combined = await call('mobile.search', { query })
    // DSH starts indexing on demand. Only its explicit in-progress state
    // permits a bounded retry. The combined view must already include Palm hits.
    const until = Date.now() + 15_000
    let pending = 0
    while (modern && combined.partial && combined.progress === 'indexing') {
      assert.equal(combined.available, true)
      assert.ok(combined.items.length >= localCount, 'Indexing hid an already available local result')
      assert.ok(Date.now() < until, 'Host search did not complete')
      pending++
      await delay(250)
      sdk = await call('session.search', { query })
      combined = await call('mobile.search', { query })
    }
    if (pending) console.log('indexing snapshots before completion', pending)
    const index = await call('mobile.search', { query, offset: 0 })
    const exact = await call('mobile.search', { query, sessionId })
    if (!modern) assert.equal(sdk.available, false, '0.3 unary search should report disabled host search')
    // No searchStream in 0.3, so a regular mobile.search only reports its local source.
    assert.equal(combined.available, modern ? true : undefined)
    assert.equal(combined.partial, false)
    assert.equal(combined.source, modern ? 'combined' : 'index')
    assert.equal(index.source, 'index')
    for (const [page, count] of [[sdk, globalCount], [combined, globalCount], [index, localCount]]) {
      assert.equal(page.items.length, count, query)
      assert.equal(new Set(page.items.map(row => row.sessionId)).size, count, 'Duplicate sessions')
      if (count === 1) assert.ok(page.items[0].sessionId === (query === '跨工作区任务' ? otherId : sessionId))
    }
    assert.equal(exact.items.length, exactCount, query)
    assert.ok(exact.items.every(row => row.sessionId === sessionId && Number.isInteger(row.seq)))
    assert.equal(new Set(exact.items.map(row => row.seq)).size, exactCount, 'Duplicate message anchors')
  }
}

assert.equal(process.argv.length, 3, 'Usage: node tools/dsh-canary/probe-compat.mjs <canary>')
await withFixture(process.argv[2], async (call, { fixture: qa, sessions }) => {
  const { workspaceId, sessionId, shortId, otherWorkspaceId, otherId } = qa
  const modern = qa.sdk.startsWith('0.4.')
  const spaces = await call('workspace.list')
  const primary = spaces.items.find(w => w.workspaceId === workspaceId)
  assert.ok(primary?.sessionIds.includes(sessionId) && primary.sessionIds.includes(shortId))
  if (modern) assert.ok(primary.defaultEnvironmentId && primary.resourcePaths?.length)
  const other = await call('session.list', { workspaceId: otherWorkspaceId })
  assert.ok(other.items.some(row => row.sessionId === otherId))
  compareOwners(spaces.items, [
    ...sessions.map(row => ({ ...row, expected: workspaceId })),
    ...other.items.map(row => ({ ...row, expected: otherWorkspaceId })),
  ])
  assert.equal(compareOwners([
    { workspaceId: 'A', path: 'D:/repo' },
    { workspaceId: 'B', path: 'D:/repo', sessionIds: ['b'], resourcePaths: ['D:/second'] },
  ], [
    { sessionId: 'b', cwd: 'D:/repo', expected: 'B' },
    { sessionId: 'c', cwd: 'D:/second/src', expected: 'B' },
    { sessionId: 'd', cwd: 'D:/repo', expected: null },
  ]), 3)

  const state = await call('mobile.sessionState', { sessionId, rows: false, fresh: true })
  assert.equal(state.source, 'events')
  assert.equal(state.canResumeQueue === true, modern)
  assert.equal(state.queue?.length, 0)
  await assert.rejects(call('session.resumeQueue', { sessionId, headId: 'invalid-fixture-head' }), /queue-unavailable/)
  assert.equal(spaces.canPinSessions, true)
  assert.ok(!spaces.pinnedSessionIds.includes(shortId), 'Expected a fresh unpinned fixture')
  try {
    const pin = await call('workspace.pinSession', { sessionId: shortId })
    assert.ok(pin.pinnedSessionIds.includes(shortId))
    assert.ok((await call('workspace.list')).pinnedSessionIds.includes(shortId))
  } finally {
    const unpin = await call('workspace.unpinSession', { sessionId: shortId })
    assert.ok(!unpin.pinnedSessionIds.includes(shortId))
  }
  assert.ok(!(await call('workspace.list')).pinnedSessionIds.includes(shortId))
  await searchChecks(call, qa, modern)
})
