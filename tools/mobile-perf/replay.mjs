/** Aggregate repeatable cold/warm browser samples. Keep raw outliers, never message text or IDs. */
export function summarizeReplay(pairs, budget) {
  if (!pairs.length) throw new Error('No complete samples')
  const timing = ['firstContentMs', 'scrollFps', 'inputLatencyMs']
  const over = item => timing.filter(key => key === 'scrollFps' ? item[key] < budget[key] : item[key] <= 0 || item[key] > budget[key])
  const result = {}
  for (const mode of ['cold', 'warm']) {
    const samples = pairs.map(pair => pair[mode])
    const metrics = [...timing, 'mounted', 'heapMiB', 'nodes', 'gap', 'peakMounted', 'duplicates']
    const summary = {}
    for (const key of metrics) {
      const values = samples.map(sample => sample?.[key]).sort((a, b) => a - b)
      if (!values.every(Number.isFinite)) throw new Error('Incomplete replay metric: ' + key)
      summary[key] = (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2
    }
    summary.maxHeapMiB = Math.max(...samples.map(item => item.heapMiB))
    summary.maxMounted = Math.max(...samples.map(item => item.peakMounted))
    summary.maxGap = Math.max(...samples.map(item => item.gap))
    summary.runsOverBudget = samples.filter(item => over(item).length > 0).length
    summary.failed = over(summary)
    if (samples.some(item => item.mounted < 1 || item.gap > 2 || item.duplicates > 0)) summary.failed.push('render')
    result[mode] = summary
  }
  return result
}

async function inspectLayout(page) {
  return await page.evaluate(() => {
    const box = document.querySelector('.chat-scroll')
    if (!box) throw new Error('No chat scroller')
    const ids = [...box.querySelectorAll('[data-message-id]')].map(node => node.dataset.messageId)
    return {
      mounted: ids.length, peakMounted: Math.max(ids.length, window.__palmReplayRows.peak),
      duplicates: Math.max(ids.length - new Set(ids).size, window.__palmReplayRows.duplicates),
      gap: Math.max(0, Math.round(box.scrollHeight - box.scrollTop - box.clientHeight)),
    }
  })
}

export async function measurePairs(count, openContext, measure, sessionId) {
  const pairs = []
  for (let index = 0; index < count; index++) {
    const context = await openContext()
    try {
      // Session content must not trigger external links or tracking pixels during a replay.
      await context.route('**/*', route => {
        const request = route.request()
        const url = new URL(request.url())
        return !['http:', 'https:'].includes(url.protocol) || url.origin === new URL(process.env.PALM_BASE ?? 'http://127.0.0.1:3080').origin
          ? route.continue() : route.abort()
      })
      const pair = {}
      const page = await context.newPage()
      // Observe committed DOM changes between the two layout samples too, without forcing layout.
      await page.addInitScript(() => {
        const stats = window.__palmReplayRows = { peak: 0, duplicates: 0 }
        new MutationObserver(() => {
          const rows = document.querySelectorAll('.chat-scroll [data-message-id]')
          if (!rows.length) return
          const keys = new Set(Array.from(rows, row => row.dataset.messageId))
          stats.peak = Math.max(stats.peak, rows.length)
          stats.duplicates = Math.max(stats.duplicates, rows.length - keys.size)
        }).observe(document, { childList: true, attributes: true, attributeFilter: ['data-message-id'], subtree: true })
      })
      const cdp = await context.newCDPSession(page)
      for (const mode of ['cold', 'warm']) {
        let initial
        const timings = await measure(page, async () => { initial = await inspectLayout(page) })
        const correctSession = await page.evaluate(id =>
          JSON.parse(localStorage.getItem('dsh-palm.last-chat.v1') ?? '{}').sessionId === id, sessionId)
        if (!correctSession) throw new Error('Wrong session loaded')
        const after = await inspectLayout(page)
        if (after.mounted === 0) throw new Error('All messages disappeared after scrolling')
        // Sampling after collection makes the retained heap comparable. Exclude GC from latency and FPS timing.
        await cdp.send('HeapProfiler.collectGarbage')
        const { usedSize } = await cdp.send('Runtime.getHeapUsage')
        const { nodes } = await cdp.send('Memory.getDOMCounters')
        pair[mode] = {
          ...timings, ...initial, nodes,
          heapMiB: Math.round(usedSize * 10 / 1048576) / 10,
          peakMounted: Math.max(initial.peakMounted, after.peakMounted),
          duplicates: Math.max(initial.duplicates, after.duplicates),
        }
      }
      pairs.push(pair)
    } finally { await context.close() }
  }
  return pairs
}
