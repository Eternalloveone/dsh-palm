/** A known blank fixture has a separate contract. Never infer one from an empty DOM. */
export async function verifyEntry(sessionId, rows, emptyId, page, rpc) {
  if (!sessionId || (sessionId !== emptyId && !rows)) throw new Error('本次入场未采集到消息行')
  if (sessionId === emptyId && rows) throw new Error('空会话意外渲染了消息')
  const matches = await page.evaluate(({ id, empty }) => {
    const current = JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}').sessionId
    if (current !== id) return false
    if (!empty) return !!document.querySelector('[data-message-id]')
    return !document.querySelector('[data-message-id]') && !!document.querySelector('textarea.chat-input')
      && [...document.querySelectorAll('.chat-typing')].some(node => node.textContent.includes('还没有消息'))
  }, { id: sessionId, empty: sessionId === emptyId })
  if (!matches) throw new Error('会话标识或最终渲染状态与样本不符')
  if (sessionId !== emptyId) return true
  const history = await rpc('session.history', { sessionId, maxMessages: 2 })
  const value = history?.value
  if (!history?.ok || value?.stale || value?.hasMore !== false || !Array.isArray(value?.events)
    || value.events.some(row => !row.event || /^(user|assistant)\/message$/.test(row.event.type))) {
    throw new Error('宿主未确认空会话')
  }
  return false
}
