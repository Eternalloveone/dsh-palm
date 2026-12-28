import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { zstdCompressSync } from 'node:zlib'
import { compareTranscript } from '../mobile-perf/compare-transcript.mjs'
import { replyServer } from './fixture-replies.mjs'
import { withFixture } from './local-fixture.mjs'
import { readSessionLogTail } from '../../packages/dsh-palm/src/session-log-tail.ts'
import { foldEvents, renderRows } from '../../packages/dsh-palm/src/mobile/render/messages.ts'
import { seedFixture } from './fixtures.mjs'
import { upgradeInputs } from './probe-upgrade.mjs'
import { comparePagedHistory, replayInputs, verifyReplayMembership } from './probe-history.mjs'
import { fixtureEnvironment } from './fixture-host.mjs'

test('fixture host drops inherited providers, credentials, proxies and startup hooks', () => {
  const root = join(tmpdir(), 'test canary')
  const inherited = {
    PATH: process.env.PATH, DEEPSEEK_API_KEY: 'private-canary-marker', PALM_PAIR: 'private-canary-marker',
    DSH_HOME: 'private-canary-marker', USERPROFILE: 'private-canary-marker', DSH_PALM_PUSH_PROXY: 'private-canary-marker',
    MY_OTHER_PROVIDER_ACCOUNT: 'private-canary-marker', NODE_OPTIONS: '--require unknown', HTTPS_PROXY: 'private-canary-marker',
    pnpm_config_frozen_lockfile: 'false', LOCALAPPDATA: join(tmpdir(), 'package-cache'),
  }
  for (const mode of ['install', 'web']) {
    const env = fixtureEnvironment(root, mode, inherited)
    assert.equal(env.DSH_HOME, join(root, 'home'))
    assert.equal(env.USERPROFILE, root)
    assert.equal(env.HOME, root)
    assert.equal(env.PATH, process.env.PATH)
    assert.equal(env.NODE_OPTIONS, undefined)
    assert.equal(env.pnpm_config_frozen_lockfile, mode === 'install' ? 'false' : undefined)
    assert.doesNotMatch(JSON.stringify(env), /private-canary-marker/)
  }
  assert.equal(inherited.DSH_HOME, 'private-canary-marker')
})

test('fixture network guard stops a non-loopback connection before a socket is opened', () => {
  const script = `
    const assert = require('node:assert/strict')
    const socket = new (require('node:net').Socket)()
    assert.throws(() => socket.connect({ host: 'example.invalid', port: 443 }), /Only loopback/)
    assert.equal(socket.connecting, false)
    socket.destroy()
  `
  execFileSync(process.execPath, ['--require', join(import.meta.dirname, 'local-only.cjs'), '-e', script], {
    env: fixtureEnvironment(tmpdir(), 'web'), windowsHide: true,
  })
})

test('upgrade check only runs on a new, unpaired 0.3 fixture with two distinct archives', t => {
  const root = mkdtempSync(join(tmpdir(), 'palm-upgrade-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const pkg = join(root, 'node_modules/@deepseek-ai/dsh/package.json')
  mkdirSync(dirname(pkg), { recursive: true })
  writeFileSync(pkg, JSON.stringify({ version: '0.3.0-rc.5' }))
  seedFixture(root)
  const before = join(root, 'old.tgz')
  const after = join(root, 'new.tgz')
  writeFileSync(before, 'old')
  writeFileSync(after, 'new')
  assert.equal(upgradeInputs(root, before, after).qa.sdk, '0.3.0-rc.5')
  assert.throws(() => upgradeInputs(root, before, before), /distinct/)
  mkdirSync(join(root, 'home/profiles'))
  assert.throws(() => upgradeInputs(root, before, after), /fresh/)
})

for (const [sdk, version] of [['0.3.0-rc.5', 2], ['0.4.0-rc.1', 3]]) {
  test('isolated fixture for DSH ' + sdk, async t => {
    const root = mkdtempSync(join(tmpdir(), 'palm-canary-test-'))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
    const pkg = join(root, 'node_modules/@deepseek-ai/dsh/package.json')
    mkdirSync(dirname(pkg), { recursive: true })
    writeFileSync(pkg, JSON.stringify({ version: sdk }))
    const f = seedFixture(root)
    const workspace = JSON.parse(readFileSync(join(root, 'home/storages/workspace.json')))
    assert.equal(workspace.unit.version, version)
    const info = workspace.tables.workspaces[f.workspaceId]
    const cwd = info.path ?? workspace.tables.environments[info.defaultEnvironmentId].resources[0].path
    const sessions = join(root, 'home/sessions')
    const read = async id => {
      const file = readdirSync(sessions, { recursive: true }).find(p => p.includes(id) && p.endsWith('.zstd'))
      const result = await readSessionLogTail(join(sessions, file), { maxFrames: 5000 })
      assert.equal(result.tornTail, false)
      assert.equal(result.from, 0)
      const [header, ...events] = result.text.trim().split('\n').map(line => JSON.parse(line))
      assert.equal(header.id, id)
      assert.equal(header.cwd, cwd)
      assert.ok(events.every((e, i) => i === e.seq))
      // Every event starts its own independent frame, including the compressed tail.
      assert.equal(result.frames, events.length + 1)
      return { header, events }
    }
    const main = (await read(f.sessionId)).events
    const copy = readdirSync(sessions, { recursive: true }).find(p => p.includes(f.sessionId) && p.endsWith('.zstd'))
    const replay = await compareTranscript(join(sessions, copy))
    assert.ok(replay.ok)
    assert.equal(replay.events, main.length)
    assert.equal(replay.series.length, 3)
    assert.ok(replay.series[0].repeats > 0)
    assert.equal(main.filter(e => e.type === 'turn/end').length, 140)
    assert.ok(main.some(e => e.type === 'request/context'))
    const child = await read(main.find(e => e.type === 'subagent/catalog').data.childId)
    assert.equal(child.header.parentSession, f.sessionId)
    assert.ok(child.events.some(e => e.type === 'subagent/descriptor'))
    assert.ok(JSON.stringify(child.events).includes(f.childText))
    assert.ok(!JSON.stringify(main).includes(f.childText))
    assert.equal((await read(f.composerId)).events.filter(e => e.type === 'user/message').length, 0)
    assert.equal((await read(f.artifactsId)).events.filter(e => e.type === 'tool/result').length, 1)
    assert.throws(() => seedFixture(root), /exists|EEXIST|existing/i)
    assert.deepEqual((await read(f.sessionId)).events, main)
  })
}

test('preflight refuses a non-loopback host, stale SDK or a different root before issuing a pair', async t => {
  const root = mkdtempSync(join(tmpdir(), 'palm-canary-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const pkg = join(root, 'node_modules/@deepseek-ai/dsh/package.json')
  mkdirSync(dirname(pkg), { recursive: true })
  writeFileSync(pkg, JSON.stringify({ version: '0.4.0-rc.1' }))
  const fixture = seedFixture(root)
  const host = { sdk: fixture.sdk, port: 34751, base: 'http://127.0.0.1:34751', pid: process.pid, isolated: true }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request') })
  const run = t.mock.fn()
  for (const override of [{ base: 'http://192.0.2.1:34751' }, { sdk: '0.3.0-rc.5' }, { pid: 0 }, { port: 0 }, { isolated: false }]) {
    writeFileSync(join(root, 'palm-host.json'), JSON.stringify({ ...host, ...override }))
    await assert.rejects(withFixture(root, run), { code: 'ERR_ASSERTION' })
  }
  writeFileSync(join(root, 'palm-host.json'), JSON.stringify(host))
  writeFileSync(join(root, 'qa-session.json'), JSON.stringify({ ...fixture, work: 'somewhere-else' }))
  await assert.rejects(withFixture(root, run), { code: 'ERR_ASSERTION' })
  assert.equal(network.mock.callCount(), 0)
  assert.equal(run.mock.callCount(), 0)
})

test('fixed-reply server handles only synthetic streaming requests and ignores billing and reminders', async t => {
  const calls = []
  const server = replyServer(calls)
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const send = model => fetch(base + '/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model, stream: true, messages: [
      { role: 'user', content: 'palm-test-once' }, { role: 'user', content: 'system reminder' },
    ] }),
  })
  assert.equal((await fetch(base + '/v1/dashboard/billing/subscription')).status, 404)
  assert.equal((await send('other')).status, 400)
  const response = await send('synthetic')
  assert.equal(response.status, 200)
  assert.match(await response.text(), /once 返回结束[\s\S]*\[DONE\]/)
  assert.deepEqual(calls, ['once'])
})

test('offline replay rejects a gap instead of treating the last segment as a full log', async t => {
  const root = mkdtempSync(join(tmpdir(), 'palm-broken-copy-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const file = join(root, 'fixture.jsonl.zstd')
  const events = [{ type: 'session' }, { seq: 0, type: 'turn/start' }, { seq: 2, type: 'turn/end' }]
  writeFileSync(file, zstdCompressSync(events.map(item => JSON.stringify(item)).join('\n')))
  await assert.rejects(compareTranscript(file), /Non-contiguous copy/)
})

test('replay checks compaction against an in-place edit and still rejects unrelated changes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'palm-replay-edit-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const file = join(root, 'fixture.jsonl.zstd')
  const result = content => ({ turn: 1, step: 1, message: { source: { callId: 'call' }, content } })
  const entries = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'call', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', data: result('long') },
    { type: 'user/message', data: { role: 'user', id: 'next', content: [{ type: 'text', text: 'next' }] } },
    { type: 'compaction/prune', data: { shadowedSeqs: [2] } },
    { type: 'tool/result', data: result('short'), surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } },
  ].map((e, seq) => ({ seq, time: seq * 100, ...e }))
  const write = () => writeFileSync(file, zstdCompressSync(
    [{ type: 'session' }, ...entries].map(e => JSON.stringify(e)).join('\n')))
  write()
  const oldFold = events => foldEvents(events.map(({ surfaceOp, ...event }) => event)).map(({ historySeq, ...row }) => row)
  const report = await compareTranscript(file, { foldEvents: oldFold, renderRows })
  assert.equal(report.ok, true)
  assert.equal(report.compaction.replacements, 1)
  assert.ok(report.compaction.rawRows.changed > 0)
  assert.equal(report.rows.changed, 0)
  assert.equal(report.rows.historyCursorsAdded, 1)
  const missingUser = events => oldFold(events).filter(row => row.kind !== 'user')
  assert.equal((await compareTranscript(file, { foldEvents: missingUser, renderRows })).ok, false)
  entries[4].data.shadowedSeqs = [1]
  write()
  await assert.rejects(compareTranscript(file), /Invalid compaction/)
})

test('paged mobile history keeps the full tool result, turn clock and request identity', async () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a', content: [{ type: 'text', text: 'done' }] } } },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'call', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { source: { callId: 'call' }, content: [{ type: 'text', text: 'result' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', id: 'next', source: { kind: 'user', rpcId: 'r' }, content: [{ type: 'text', text: 'next' }] } },
  ].map((e, seq) => ({ seq, time: (seq + 1) * 1000, ...e }))
  const read = (alter = () => {}) => async ({ beforeSeq, maxRows }) => {
    const tail = beforeSeq === undefined
    if (tail) assert.equal(maxRows, 16)
    else assert.equal(beforeSeq, 5)
    const rows = JSON.parse(JSON.stringify(foldEvents(tail ? events.slice(5) : events.slice(0, 5))))
    for (const row of rows) row.searchText = 'server enrichment'
    const page = { rows, maxSeq: tail ? 5 : 4, throughSeq: 5, source: 'events', hasMore: tail }
    alter(page, tail)
    return page
  }
  const result = await comparePagedHistory(events, read())
  assert.equal(result.olderPages, 1)
  assert.equal(result.messages, 2)
  assert.deepEqual(result.kinds, { user: 1, assistant: 1, command: 0 })
  assert.equal(result.ok, true)
  for (const alter of [
    (page, tail) => { if (!tail) page.rows[0].tools[0].output = 'obsolete' },
    (page, tail) => { if (!tail) page.rows[0].durationMs = 0 },
    (page, tail) => { if (tail) page.rows[0].requestId = 'wrong' },
    (page, tail) => { if (!tail) page.rows = [] },
  ]) {
    const mismatch = await comparePagedHistory(events, read(alter))
    assert.equal(mismatch.ok, false)
    assert.doesNotMatch(JSON.stringify(mismatch), /obsolete|wrong|result|next/)
  }
  for (const alter of [
    page => { page.stale = true },
    page => { page.throughSeq++ },
    page => { page.source = 'legacy' },
    (page, tail) => { if (!tail) page.maxSeq = 5 },
    (page, tail) => { if (!tail) { page.rows = []; page.hasMore = true } },
  ]) await assert.rejects(comparePagedHistory(events, read(alter)), /page|cursor/i)
})

test('read-only replay rejects a live profile or unrelated log before pairing', t => {
  const root = mkdtempSync(join(tmpdir(), 'palm-history-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const sessionId = 'session-01234567-89ab-cdef'
  const file = join(root, 'home', 'sessions', 'fixture', sessionId, 'session.v4.jsonl.zstd')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '', { mode: 0o444 })
  const host = { pid: process.pid, runner: root, home: join(root, 'home'), port: 34999, base: 'http://127.0.0.1:34999' }
  writeFileSync(join(root, 'qa-session.json'), JSON.stringify({ sessionId, workspaceId: 'fixture' }))
  writeFileSync(join(root, 'own.pid'), String(process.pid))
  const config = join(root, 'palm-host.json')
  writeFileSync(config, JSON.stringify(host))
  assert.equal(replayInputs(root, [file]).samples[0].sessionId, sessionId)
  assert.throws(() => replayInputs(root, [file, file]))
  assert.throws(() => replayInputs(root, [config]))
  writeFileSync(config, JSON.stringify({ ...host, base: 'https://example.invalid' }))
  assert.throws(() => replayInputs(root, [file]))
  writeFileSync(config, JSON.stringify({ ...host, home: root }))
  assert.throws(() => replayInputs(root, [file]))
})

test('direct reads cannot hide a stale workspace ID or a missing session in the drawer', async () => {
  const samples = [{ sessionId: 'a' }, { sessionId: 'b' }]
  const call = async (name, args) => name === 'workspace.list'
    ? { items: [{ workspaceId: 'new', sessionIds: ['a', 'b'] }] }
    : { items: args.workspaceId === 'new' ? samples : [] }
  await verifyReplayMembership(call, 'new', samples)
  await assert.rejects(verifyReplayMembership(call, 'old', samples), /workspace/)
  await assert.rejects(verifyReplayMembership(async (name, args) => name === 'session.list'
    ? { items: samples.slice(0, 1) } : call(name, args), 'new', samples), /list/)
})

test('viewport regression checks every resize, draft, identity and bottom position', async () => {
  const { verifyViewport, viewportSteps } = await import('./probe-viewport.mjs')
  assert.equal(viewportSteps.length, 10)
  const rows = viewportSteps.map(([label, w, h]) => ({
    label, w, h, scrollW: w, inputVisible: true, rows: 35, gap: 0,
    wrongSession: false, repeated: 0, draftMatches: true,
  }))
  const result = { rows, loads: 2, errors: 0, prompts: 0, external: 0, coldMs: 3200 }
  verifyViewport(result)
  for (const change of [{ loads: 3 }, { errors: 1 }, { prompts: 1 }, { external: 1 },
    { coldMs: 0 }, { rows: rows.slice(0, -1) }]) {
    assert.throws(() => verifyViewport({ ...result, ...change }))
  }
  for (const bad of [{ w: 390 }, { h: 844 }, { label: 'wrong' }, { scrollW: 322 },
    { inputVisible: false }, { rows: 0 }, { rows: 98 }, { gap: 3 }, { gap: NaN },
    { wrongSession: true }, { repeated: 1 }, { draftMatches: false }]) {
    assert.throws(() => verifyViewport({ ...result, rows: rows.map(r => r.label === 'narrow' ? { ...r, ...bad } : r) }))
  }
})
