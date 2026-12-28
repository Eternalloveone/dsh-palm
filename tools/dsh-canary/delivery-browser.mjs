/** Synthetic, user-visible queue actions, then two tabs sharing one offline outbox. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function until(condition, timeout = 12_000) {
  const end = Date.now() + timeout
  while (!await condition()) {
    assert.ok(Date.now() < end, 'Timed out waiting for ' + condition.toString().slice(0, 120))
    await delay(150)
  }
}

async function runningChecks({ sessionId, qa, base, deviceId }) {
  for (const script of ['stress-entry.mjs', 'stress-proc.mjs']) {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../mobile-render-audit', script), '--running'], {
      env: { ...process.env, PALM_TEST_SESSION: sessionId, PALM_WORKSPACE: qa.workspaceId, PALM_BASE: base,
        PALM_PAIR: deviceId, PALM_VISUAL_COMPOSER: qa.composerId },
      windowsHide: true, stdio: 'inherit', timeout: 150_000,
    })
    const [status] = await once(child, 'exit')
    assert.equal(status, 0, script)
  }
}

export async function exerciseQueue(host) {
  const { call, calls, sessionId, state, page, button, send, input } = host
  const intents = []
  page.on('request', r => {
    if (r.url().endsWith('/m/api/session.prompt')) intents.push(r.postDataJSON()?.payload)
  })
  await send('hold')
  await until(() => calls.includes('hold'))
  await button('停止').first().waitFor()
  if (host.stress) await runningChecks(host)
  await send('takeback', true)
  await page.locator('.queue-dockCount').waitFor()
  await input.fill('保留草稿')
  const withdraw = async () => {
    await button('这条消息的更多操作').click()
    await page.getByText('撤回并放回输入框', { exact: true }).click()
  }
  // Reject the first removal before it reaches DSH, then allow a real withdrawal.
  await page.route('**/m/api/session.updateQueue', route => route.abort(), { times: 1 })
  await withdraw()
  await page.getByText(/删除没成功/).first().waitFor()
  assert.equal(await input.inputValue(), '保留草稿')
  assert.equal((await state()).queue[0]?.text, 'palm-test-takeback')
  await withdraw()
  await until(async () => (await input.inputValue()) === '保留草稿\npalm-test-takeback')
  assert.equal((await state()).queue.length, 0)

  await send('again', true)
  await page.locator('.queue-dockCount').waitFor()
  const queued = intents.at(-1)
  assert.ok(queued?.requestId && queued.sessionId === sessionId)
  assert.ok((await call('session.deliveryCheck', { sessionId, requestId: queued.requestId })).accepted)
  // A second transport attempt for the same intent must not append a second item.
  assert.ok((await call('session.prompt', queued)).accepted)
  const original = await state()
  assert.equal(original.queue.length, 1)
  await button('这条消息的更多操作').click()
  await page.getByText('编辑', { exact: true }).first().click()
  await page.getByLabel('编辑排队消息').fill('palm-test-changed')
  await page.locator('.queue-dockEditSave').click()
  await until(async () => (await state()).queue[0]?.text === 'palm-test-changed')
  await button('停止').first().click()
  await delay(200)
  if (await button('确认停止').isVisible()) await button('确认停止').click()
  await until(async () => !(await state()).turn?.running)
  const paused = await state()
  assert.equal(paused.queue.length, 1)
  assert.equal(paused.queue[0].id, original.queue[0].id)
  assert.equal(paused.queue[0].text, 'palm-test-changed')
  if (host.qa.sdk === '0.3.0-rc.5') {
    // A legacy host cannot resume. No new prompt should be synthesized.
    assert.ok(!paused.canResumeQueue)
    await assert.rejects(call('session.resumeQueue', { sessionId, headId: paused.queue[0].id }), /queue-unavailable/)
    assert.equal(await button('继续执行队列').count(), 0)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.queue-dockCount').waitFor()
    assert.equal(await button('继续执行队列').count(), 0)
    assert.equal((await state()).queue[0]?.id, original.queue[0].id)
    await withdraw()
    await until(async () => (await input.inputValue()) === 'palm-test-changed')
    assert.equal((await state()).queue.length, 0)
    assert.deepEqual(calls, ['hold'])
    assert.equal(intents.length, 3)
    assert.equal(new Set(intents.map(e => e.requestId)).size, 3)
    const history = await call('session.history', { sessionId })
    assert.equal(history.events.filter(e => e.event?.type === 'turn/start').length, 1)
    console.log('PASS 撤回失败与恢复、重复请求、编辑、停止、旧宿主禁止恢复、刷新后仍可撤回')
    return
  }
  await assert.rejects(call('session.resumeQueue', { sessionId, headId: 'obsolete-head' }), /queue-unavailable/)
  await button('继续执行队列').waitFor()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await button('继续执行队列').waitFor()
  assert.deepEqual(calls, ['hold'])
  await button('继续执行队列').click()
  await until(() => calls.includes('changed'))
  await until(async () => { const s = await state(); return !s.turn?.running && !s.queue.length })
  await page.locator('.queue-dockCount').waitFor({ state: 'hidden' })
  await page.getByText('已收到本地验证 changed 返回结束。', { exact: true }).first().waitFor()
  const rows = page.locator('[data-message-id]')
  assert.equal(await rows.filter({ hasText: 'palm-test-hold' }).count(), 1)
  assert.equal(await rows.filter({ hasText: /palm-test-(again|takeback)/ }).count(), 0)
  assert.equal(await rows.filter({ hasText: 'palm-test-changed' }).count(), 1)
  const ids = await rows.evaluateAll(nodes => nodes.map(n => n.dataset.messageId))
  assert.equal(ids.length, new Set(ids).size)
  const history = await call('session.history', { sessionId })
  assert.equal(history.events.filter(e => e.event?.type === 'turn/start').length, 2)
  assert.equal(intents.length, 3)
  assert.equal(new Set(intents.map(e => e.requestId)).size, 3)
  assert.deepEqual(calls, ['hold', 'changed'])
  console.log('PASS 撤回失败与恢复、重复请求、编辑、停止、错误队首、刷新后恢复、历史与界面一致')
}

function outbox(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const db = indexedDB.open('dsh-palm')
    db.onsuccess = () => {
      const tx = db.result.transaction('outbox')
      const read = tx.objectStore('outbox').getAll()
      tx.oncomplete = () => { db.result.close(); resolve(read.result) }
      tx.onabort = () => { db.result.close(); reject(tx.error) }
    }
    db.onerror = () => reject(db.error)
  }))
}

export function exerciseOffline(host) {
  return lostReceipt(host, 'manual')
}

export function exerciseReconnect(host) {
  return lostReceipt(host, 'reconnect')
}

async function lostReceipt({ ctx, page, send, calls, call, sessionId }, mode) {
  const second = await ctx.newPage()
  await second.goto(page.url(), { waitUntil: 'domcontentloaded' })
  await second.locator('.chat-composer textarea').first().waitFor()
  let lost = false, hideReceipt = true, verified = false
  const attempts = [], receipts = []
  const label = mode === 'manual' ? 'once' : 'auto'
  const prior = [...calls]
  await ctx.route('**/m/api/session.prompt', async route => {
    attempts.push(route.request().postDataJSON().payload.requestId)
    const frame = await (await route.fetch()).json()
    if (!lost && frame.result?.value?.accepted === true) {
      lost = true
      frame.result.value = {}
    }
    await route.fulfill({ json: frame })
  })
  await ctx.route('**/m/api/session.deliveryCheck', async route => {
    // Sample the fault when the request is made. A reconnect check already
    // in flight must never consume the receipt reserved for a manual click.
    const hidden = hideReceipt
    const frame = await (await route.fetch()).json()
    if (frame.result?.value?.accepted) verified = true
    if (hidden) frame.result.value = { accepted: false }
    else if (frame.result?.value?.accepted) receipts.push(route.request().postDataJSON().payload.requestId)
    await route.fulfill({ json: frame })
  })
  const disconnect = async () => {
    await ctx.setOffline(true)
    for (const tab of [page, second]) await tab.locator('.chat-offline-banner[data-state=off]').waitFor()
  }
  const reviews = [page, second].map(tab => tab.getByRole('group', { name: '核实离线消息' }))
  await disconnect()
  await send(label)
  await until(async () => (await outbox(page)).length === 1)
  const original = (await outbox(page))[0].id
  await ctx.setOffline(false)
  await until(() => lost && verified)
  for (const review of reviews) await review.waitFor()
  const [item] = await outbox(page)
  assert.equal(item.sending, true)
  await disconnect()
  assert.deepEqual(attempts, [original])
  assert.equal((await outbox(page))[0]?.claim, item.claim)
  if (mode === 'manual') {
    // A review can render from the previous connection before either tab
    // finishes its automatic check. Wait for both masked responses.
    const masked = [page, second].map(tab => tab.waitForResponse('**/m/api/session.deliveryCheck', { timeout: 12_000 }))
    const [, ...responses] = await Promise.all([ctx.setOffline(false), ...masked])
    for (const response of responses) {
      assert.equal((await response.json()).result.value.accepted, false)
    }
    for (const review of reviews) await review.waitFor()
    assert.equal((await outbox(page))[0]?.claim, item.claim)
    hideReceipt = false
    await reviews[0].getByRole('button', { name: '核实送达' }).click()
  } else {
    hideReceipt = false
    await ctx.setOffline(false)
  }
  await until(() => receipts.length > 0)
  for (const tab of [page, second]) await tab.locator('.chat-offline-banner[data-state=off]').waitFor({ state: 'hidden' })
  for (const review of reviews) await review.waitFor({ state: 'hidden' })
  await until(async () => (await outbox(page)).length === 0)
  await until(() => calls.includes(label))
  for (const tab of [page, second]) {
    await tab.getByText('已收到本地验证 ' + label + ' 返回结束。', { exact: true }).first().waitFor({ timeout: 12_000 })
    assert.equal(await tab.locator('[data-message-id]').filter({ hasText: 'palm-test-' + label }).count(), 1)
  }
  assert.deepEqual(attempts, [original])
  assert.deepEqual([...new Set(receipts)], [original])
  assert.deepEqual(calls, [...prior, label])
  const history = await call('session.history', { sessionId })
  assert.equal(history.events.filter(e => e.event?.type === 'turn/start').length, 1)
  console.log('PASS 双标签断网重连、响应丢失、延迟回执、一次受理、两页同步清理', mode)
}
