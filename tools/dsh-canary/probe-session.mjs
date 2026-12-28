import assert from 'node:assert/strict'
import { withCanary } from './rpc.mjs'

await withCanary(async call => {
  const spaces = await call('workspace.list')
  const first = (spaces.workspaces ?? spaces.items)?.[0]
  const workspaceId = first?.workspaceId ?? first?.id
  const { sessionId } = await call('session.create', workspaceId ? { workspaceId } : {})
  assert.ok(sessionId, '金丝雀没有返回新会话 ID')
  try {
    await call('session.rename', { sessionId, title: 'palm-canary' })
    await call('session.models', { sessionId })
    const history = await call('session.history', { sessionId })
    assert.ok(Array.isArray(history.events))
    const chat = await call('mobile.readChat', { sessionId, maxRows: 50 })
    assert.ok(Array.isArray(chat.rows))
    const state = await call('mobile.sessionState', { sessionId })
    assert.ok(state.sessionId === sessionId && Array.isArray(state.rows))
    for (const method of ['mobile.turnOutline', 'mobile.turnState', 'mobile.inbox', 'mobile.pending']) {
      await call(method, { sessionId })
    }
    const children = await call('subagent.list', { parentSessionId: sessionId })
    assert.ok(Array.isArray(children.entries))
    const delivery = await call('session.deliveryCheck', { sessionId, requestId: 'never-sent' })
    assert.equal(delivery.accepted, false)
  } finally {
    const archived = await call('workspace.archiveSession', { sessionId })
    assert.ok(archived.archivedSessionIds?.includes(sessionId), '金丝雀未确认归档刚刚创建的空会话')
  }
})
