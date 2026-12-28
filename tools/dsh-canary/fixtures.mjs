/** Build local, deterministic-shape v4 logs. No DSH requests, credentials, model or file edits. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

function write(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2), { flag: 'wx' })
}

const childText = '子会话验证输出'
const newId = () => 'session-' + randomUUID()
const text = value => ({ type: 'text', text: value })

function writeSession(home, cwd, id, turns, createdAt, options = {}) {
  const header = { type: 'session', version: 4, id, createdAt, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
  const records = [header]
  const add = (type, data, message = false) => {
    records.push({ type, seq: records.length - 1, time: createdAt + records.length * 25, data,
      ...(message ? { surfaceOp: 'append' } : {}) })
  }
  if (options.parent) {
    Object.assign(header, { origin: 'subagent', parentSession: options.parent, delegationDepth: 1 })
    add('subagent/descriptor', { version: 3, mode: 'one-shot', provider: 'offline', label: '后台检查' })
  }
  add('permission/preset', { preset: 'workspace-write' })
  add('sandbox/mode', { mode: 'workspace-write' })
  add('approval/policy', { policy: 'ask' })
  if (turns) add('session/title', { title: options.title ?? '离线会话回归', messageSeqs: [], source: { kind: 'user' } })
  for (let turn = 1; turn <= turns; turn++) {
    const edit = options.artifact || (options.main && (turn % 4 === 0 || turn === turns - 1))
    const usage = options.main && turn === turns
    const assistant = (step, content, withUsage = false) => add('assistant/message', {
      turn, step, stream: [],
      message: { id: 'reply-' + turn + '-' + step, role: 'assistant', source: { kind: 'model', provider: 'offline', model: 'synthetic' }, content },
      ...(withUsage ? { usage: { inputTokens: 24000, outputTokens: 400, totalTokens: 24400 } } : {}),
    }, true)
    add('turn/start', { turn })
    add('user/message', { role: 'user', id: 'question-' + turn, source: { kind: 'user' },
      content: [text('检查第 ' + turn + ' 组的会话记录与重启后的同步结果。')] }, true)
    add('step/start', { turn, step: 1 })
    if (edit) {
      // These are event payloads only. Nothing under these paths is opened or changed.
      const path = join(cwd, options.artifact ? 'pr8-review.json' : 'checklist.md')
      const callId = 'fixture-tool-' + turn
      const diff = { path, oldText: '初稿', newText: '列表与历史 第' + turn + '组' }
      const args = JSON.stringify(diff)
      assistant(1, [text('读取本地检查记录。'), { type: 'tool-call', id: callId, name: 'edit', arguments: args }])
      add('tool/call', { turn, step: 1, callId, name: 'edit', arguments: args })
      add('tool/result', {
        turn, step: 1,
        message: { id: 'result-' + turn, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [text('已更新本地检查记录')] },
        meta: { path, diffs: [diff] },
      }, true)
      if (!options.artifact) add('deliverables/presented', { turn, callId, files: [{ path, description: '离线会话检查记录' }] })
      add('step/end', { turn, step: 1 })
      add('step/start', { turn, step: 2 })
    }
    const step = edit ? 2 : 1
    if (usage) add('request/context', { turn, step, contextWindow: 100000 })
    const reply = options.parent ? childText + ' ' + turn : usage
      ? '离线回归清单\n\n| 检查项 | 结果 |\n| --- | --- |\n| 缓存\\|历史 | 完成 |'
      : '第 ' + turn + ' 组已完成。会话重启后，列表与会话历史都能读取。\n\n待发队列仍保留了离线记录，恢复连接后已同步。'
    assistant(step, [text(reply)], usage)
    add('step/end', { turn, step })
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  if (options.main) add('subagent/catalog', {
    version: 1, childId: options.main, childCreatedAt: createdAt + 1000, mode: 'one-shot', label: '后台检查',
  })
  const dir = '--' + cwd.replace(/[:\\/]+/g, '-') + '--'
  // DSH tail reads seek to an individual frame. One big compression stream loses this property.
  const frames = records.map(record => zstdCompressSync(Buffer.from(JSON.stringify(record) + '\n')))
  write(join(home, 'sessions', dir, id, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
}

export function seedFixture(directory) {
  const root = realpathSync.native(directory)
  const sdk = JSON.parse(readFileSync(join(root, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version
  if (!['0.4.0-rc.1', '0.3.0-rc.5'].includes(sdk)) throw new Error('Unsupported fixture SDK ' + sdk)
  const version = sdk.startsWith('0.4.') ? 3 : 2
  const home = join(root, 'home')
  mkdirSync(home) // Deliberately refuses any existing DSH_HOME, even an empty directory or junction.
  const work = join(root, 'qa-notes')
  const other = join(root, 'qa-separate')
  const empty = join(root, 'qa-empty')
  const now = Date.now()
  const stamp = new Date(now - 300000).toISOString()
  const workspaces = {}
  const environments = {}
  function workspace(path, title, sessionIds) {
    mkdirSync(path)
    const id = randomUUID()
    const times = { createdAt: stamp, updatedAt: stamp }
    workspaces[id] = { title, sessionIds, ...times }
    if (version === 2) workspaces[id].path = path
    else {
      const env = randomUUID()
      workspaces[id].defaultEnvironmentId = env
      environments[env] = { resources: [{ kind: 'dir', path }], ...times }
    }
    return id
  }

  const [sessionId, shortId, otherId, childId, composerId, artifactsId] = Array.from({ length: 6 }, newId)
  const workspaceId = workspace(work, 'qa-notes', [sessionId, shortId, artifactsId, composerId])
  const otherWorkspaceId = workspace(other, 'qa-separate', [otherId])
  const emptyWorkspaceId = workspace(empty, 'qa-empty', [])
  write(join(home, 'storages/workspace.json'), {
    unit: { name: 'workspace', version },
    global: { initialized: true, workspaceIds: [workspaceId, otherWorkspaceId, emptyWorkspaceId], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces, ...(version === 3 ? { environments } : {}) },
  })
  writeSession(home, work, sessionId, 140, now - 60000, { main: childId })
  writeSession(home, work, childId, 6, now - 59000, { parent: sessionId })
  writeSession(home, work, shortId, 6, now - 120000, { title: '短会话' })
  writeSession(home, other, otherId, 20, now - 150000, { title: '跨工作区任务' })
  writeSession(home, work, composerId, 0, now - 240000)
  writeSession(home, work, artifactsId, 1, now - 220000, { artifact: true, title: '产物示例' })
  write(join(home, 'dsh-palm-perf/finished-runs.json'), [
    { sessionId: otherId, title: '发布前回归任务', finishedAt: now - 10000, status: 'done', durationMs: 60000 },
  ])
  const fixture = { kind: 'palm-synthetic-v1', sdk, sessionId, workspaceId, work, shortId, otherId, otherWorkspaceId,
    emptyWorkspaceId, childText, composerId, artifactsId }
  write(join(root, 'qa-session.json'), fixture)
  return fixture
}

if (import.meta.main) seedFixture(process.argv[2])
