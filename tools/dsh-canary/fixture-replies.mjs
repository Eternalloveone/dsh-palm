/** Start an isolated DSH process and a local, fixed-response streaming fixture.
 * No provider settings, pairing material or prompts are read from the user's home. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fixtureEnvironment } from './fixture-host.mjs'
import { once } from 'node:events'
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function replyServer(calls) {
  return createServer(async (req, res) => {
    // The stock UI may also ask for a billing dashboard. This is a keyless test provider.
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        assert.ok(body.length < 2_000_000)
      }
      const { messages, model, stream } = JSON.parse(body)
      assert.equal(model, 'synthetic')
      assert.ok(stream)
      // DSH may append additional user-role reminders after the actual submission.
      const last = messages.findLast(m => m.role === 'user' && JSON.stringify(m.content ?? '').includes('palm-test-'))
      const label = JSON.stringify(last?.content ?? '').match(/palm-test-([a-z]+)/)?.[1]
      assert.ok(label)
      const id = 'test-' + calls.push(label)
      const header = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
        ...header, choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n')
      if (label === 'hold') {
        emit({ role: 'assistant', reasoning_content: '本地测试进度 1' })
        await delay(180)
        if (res.destroyed) return
        emit({ reasoning_content: '、2。' })
      }
      emit({ role: 'assistant', content: '已收到本地验证' })
      if (label === 'hold') return // the client must cancel this turn
      await delay(100)
      if (res.destroyed) return
      emit({ content: ' ' + label + ' 返回结束。' })
      emit({}, 'stop')
      res.end('data: [DONE]\n\n')
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
}

const loop = '127.0.0.1'
async function listen(server) {
  server.listen(0, loop)
  await once(server, 'listening')
  return server.address().port
}

function overlay(base, port) {
  return `- id: dsh-palm
  config:
    publicBaseUrl: ${base}
- id: llm-pi-ai
  config:
    providers:
      palm-replies:
        apiKeyEnv: PALM_REPLIES_FIXTURE
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: synthetic
            contextWindow: 64000
            maxTokens: 4096
- id: agent-default-model
  config:
    provider: palm-replies
    model: synthetic
`
}

export async function withReplies(directory, run) {
  const dir = realpathSync.native(directory)
  const home = join(dir, 'home')
  const qa = JSON.parse(readFileSync(join(dir, 'qa-session.json'), 'utf8'))
  assert.equal(qa.kind, 'palm-synthetic-v1')
  assert.ok(['0.3.0-rc.5', '0.4.0-rc.1'].includes(qa.sdk))
  assert.equal(JSON.parse(readFileSync(join(dir, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version, qa.sdk)
  assert.equal(qa.work, join(dir, 'qa-notes'))
  assert.equal(realpathSync.native(home), home)
  assert.ok(!existsSync(join(dir, 'palm-host.json')), 'Use a separate fixture prepared with -PrepareOnly')
  const web = join(home, 'profiles/web')
  assert.ok(existsSync(join(web, 'node_modules/@eternalloveone/dsh-palm/lib/index.js')))
  const calls = []
  const replies = replyServer(calls)
  const reservation = createServer()
  const patch = join(dir, 'temporary-replies.yml')
  let child, created = false
  try {
    const port = await listen(reservation)
    const base = 'http://' + loop + ':' + port
    const replyPort = await listen(replies)
    writeFileSync(patch, overlay(base, replyPort), { flag: 'wx' })
    created = true
    const env = { ...fixtureEnvironment(dir, 'web'), PALM_REPLIES_FIXTURE: 'test-only' }
    await new Promise(resolve => reservation.close(resolve))
    child = spawn(process.execPath, [
      '--require', join(import.meta.dirname, 'local-only.cjs'), join(dir, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
      'web', '--patch', patch, '--port', String(port), '--host', loop, '--trusted-host', loop + ':' + port, '--no-open',
    ], { env, cwd: dir, windowsHide: true, stdio: 'ignore' })
    await once(child, 'spawn')
    const deadline = Date.now() + 45_000
    for (;;) {
      assert.ok(child.exitCode === null && Date.now() < deadline, 'Local fixture host did not start')
      const response = await fetch(base + '/m/', { redirect: 'error', signal: AbortSignal.timeout(1500) }).catch(() => null)
      if (response?.ok) { await response.body?.cancel(); break }
      await delay(300)
    }
    process.env.PALM_CANARY_PORT = String(port)
    const rpc = await import('./rpc.mjs')
    assert.equal(rpc.base, base)
    await rpc.withCanary(async (call, device) => {
      const list = await call('session.list', { workspaceId: qa.workspaceId })
      assert.ok(list.items.some(item => item.sessionId === qa.sessionId), 'Wrong workspace')
      await run({ call, qa, calls, ...device })
    })
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
    if (reservation.listening) reservation.close()
    replies.closeAllConnections()
    replies.close()
    if (created) unlinkSync(patch)
  }
}
