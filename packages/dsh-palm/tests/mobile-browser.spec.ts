/**
 * Opt-in Chromium integration test. Run after the production build with
 * PALM_PLAYWRIGHT pointing at a Playwright installation (or 'playwright').
 * The temporary host, browser context, device id, logs and prompts are synthetic.
 */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { it, expect, vi } from 'vitest'
import { makeMobileRoutes } from '../src/mobile-routes.ts'
import { makeMobileApiRoutes } from '../src/mobile-api.ts'
import { PendingTracker } from '../src/mobile-pending.ts'
import { installProjectionHost } from '../src/host/live-projections.ts'
import { ChatWindowService } from '../src/chat-window.ts'
import { resetLogPathCache } from '../src/mobile-log-source.ts'

vi.mock('../src/voice-transcribe.ts', () => ({
  transcribeWav: vi.fn(), resolveTranscribeServices: async () => [],
}))

const first = 'browser-long'
const second = 'browser-short'
const workspace = 'browser-local'
const blankSpace = 'blank-workspace'
const child = 'browser-child'
const mixedId = 'browser-mixed'

type Event = { type: string; seq: number; time: number; data: unknown }
type Frame = { rpcId: string; payload: { type: string; sessionId: string; event: Event } }

function fixture(root: string) {
  const events = new Map<string, Event[]>()
  const sent: Array<Record<string, unknown>> = []
  const receivers = new Set<(frame: Frame) => void>()
  function append(id: string, type: string, data: unknown, live = false): void {
    const log = events.get(id)!
    const event = { type, seq: log.length + 1, time: id === child ? Date.now() : Date.now() - 100_000 + log.length, data }
    log.push(event)
    appendFileSync(join(root, 'sessions', workspace, id, 'session.v4.jsonl.zstd'),
      zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))
    if (live) {
      for (const push of receivers) push({ rpcId: 'fixture-' + event.seq, payload: { type: 'session/event', sessionId: id, event } })
    }
  }
  function user(id: string, text: string, live = false) {
    append(id, 'user/message', { id: id + '-u' + (events.get(id)!.length + 1), role: 'user', content: [{ type: 'text', text }] }, live)
  }
  const titles = ['长会话浏览测试', '短会话浏览测试']
  const ids = [first, second]
  const created: string[] = []
  const starts: Array<{ requestId: string; sessionId: string }> = []
  const archived = new Set<string>()
  function initialize(id: string) {
    mkdirSync(join(root, 'sessions', workspace, id), { recursive: true })
    events.set(id, [])
    append(id, 'session', { id })
  }
  ids.forEach(initialize)
  function seedMixedHistory() {
    const id = mixedId
    initialize(child)
    append(child, 'turn/start', { turn: 1 })
    user(child, '只读验证')
    append(child, 'assistant/message', { turn: 1, step: 1, message: { id: 'child-answer', role: 'assistant',
      content: [{ type: 'text', text: '只读子任务结果' }] } })
    installProjectionHost({
      sessions: { get: (key: string) => key === id ? { id } : undefined },
      sessionProjections: { snapshot: () => ({ values: { contextPressure: {
        contextWindow: 100_000, pressureTokens: 83_000, projectedTokens: 31_000,
      } } }) },
    })
    ids.push(id)
    titles.push('图文工具记录')
    initialize(id)
    for (let turn = 1; turn <= 140; ++turn) {
      let step = 1
      const emit = (type: string, data: object) => append(id, type, { turn, step, ...data })
      emit('turn/start', {})
      user(id, '检查工具记录第 ' + turn + ' 组，演示重启后的列表和缓存。')
      emit('step/start', {})
      if (turn % 4 === 0 || turn === 139) {
        const callId = 'call-' + turn
        const path = join(root, 'checklist.md')
        const args = JSON.stringify({ path, oldText: '初稿', newText: '历史 ' + turn })
        emit('assistant/message', { message: { role: 'assistant', id: 'edit-' + turn,
          content: [{ type: 'text', text: '读取本地检查记录' }, { type: 'tool-call', id: callId, name: 'edit', arguments: args }] } })
        emit('tool/call', { callId, name: 'edit', arguments: args })
        emit('tool/result', { message: { id: 'result-' + turn, role: 'tool', toolCallId: callId,
          content: [{ type: 'text', text: '已更新' }] }, meta: { path, diffs: [JSON.parse(args)] } })
        emit('deliverables/presented', { callId, files: [{ path, description: '检查记录' }] })
        emit('step/end', {})
        step++
        emit('step/start', {})
      }
      const text = '第 ' + turn + ' 组已完成。\n\n列表与会话历史都能读取，详细记录见 `checklist.md`。'
      emit('assistant/message', { message: { id: 'final-' + turn, role: 'assistant', content: [{ type: 'text', text }] } })
      emit('step/end', {})
      emit('turn/end', { reason: { kind: 'completed' } })
    }
    return id
  }
  for (let i = 1; i <= 520; i++) {
    const search = i === 371 || i === 510 ? ' 跨页关键词' : ''
    user(first, '样本行 ' + String(i).padStart(3, '0') + ' · ' + '滚动验证 '.repeat(i % 9) + search)
  }
  user(second, '离线也能看见我')
  const history = async (id: string, before: number | undefined, limit = 25) => {
    const rows = (events.get(id) ?? []).filter(event => before === undefined || event.seq < before)
    return { events: rows.slice(-limit).map(event => ({ event })), hasMore: rows.length > limit }
  }
  const ok = (value: unknown) => ({ rpcId: 'fixture', result: { ok: true, value } })
  const apiProxy = {
    workspace: {
      list: async () => ok({ items: [
        { workspaceId: workspace, title: '回归测试', path: root, sessionIds: ids.filter(id => !created.includes(id)) },
        { workspaceId: blankSpace, title: '空白工作区', path: join(root, 'empty'), sessionIds: created },
      ], archivedSessionIds: [...archived] }),
      archiveSession: async ({ payload }: any) => {
        if (!availability.archive) return ok({ archivedSessionIds: ['another-session'] })
        archived.add(payload.sessionId)
        return ok({ archivedSessionIds: [...archived] })
      },
    },
    sessions: {
      create: async ({ payload }: any) => {
        if (payload.workspaceId !== blankSpace) throw new Error('unexpected target workspace')
        const sessionId = 'first-message-' + created.length
        ids.push(sessionId)
        created.push(sessionId)
        titles.push('新记录')
        initialize(sessionId)
        return ok({ sessionId })
      },
      list: async () => ok({ items: ids.map((sessionId, i) => ({
        sessionId, workspaceId: created.includes(sessionId) ? blankSpace : workspace, title: titles[i],
        cwd: created.includes(sessionId) ? join(root, 'empty') : root, running: false,
        updatedAt: Date.now() - i * 1000, projections: { values: { title: titles[i], inbox: {}, goal: null } },
      })) }),
      history: async ({ payload }: any) => ok(await history(payload.sessionId, payload.beforeSeq, payload.maxMessages)),
      rename: async ({ payload }: any) => {
        titles[ids.indexOf(payload.sessionId)] = payload.title
        return ok({ sessionId: payload.sessionId, title: payload.title })
      },
      prompt: async ({ payload }: any) => {
        if (created.includes(payload.sessionId)) {
          starts.push({ requestId: payload.requestId, sessionId: payload.sessionId })
          if (starts.length === 1) return ok({ accepted: false })
          user(payload.sessionId, payload.content[0].text)
        }
        sent.push(payload)
        return ok({ accepted: true })
      },
      models: async () => ok({ current: { provider: 'local', model: 'sandbox' }, models: [] }),
      search: async () => ok({ items: [] }),
    },
    agentPresets: { list: async () => ok({ presets: [], authorable: false, hasDocument: false }) },
    subagents: { list: async ({ payload }: any) => ok({ entries: payload.parentSessionId === mixedId
      ? [{ kind: 'child', id: child, activity: 'running', label: '后台检查', hasChildren: false }] : [] }) },
    settings: { describe: async () => ok({ writable: false, namespaces: [] }) },
    events: {
      async *mux(_request: unknown, signal: AbortSignal, filter: (frame: Frame['payload']) => boolean) {
        const queue: Frame[] = []
        let wake = (): void => {}
        const push = (frame: Frame) => { queue.push(frame); wake() }
        receivers.add(push)
        const close = () => wake()
        signal.addEventListener('abort', close)
        try {
          while (!signal.aborted) {
            if (!queue.length) await new Promise<void>(resolve => { wake = resolve })
            const frame = queue.shift()
            if (frame && (!filter || filter(frame.payload))) yield frame
          }
        } finally {
          signal.removeEventListener('abort', close)
          receivers.delete(push)
        }
      },
    },
    setPhoneConnected: () => {},
    pendingFrames: () => [],
  }
  const routes = [...makeMobileRoutes(), ...makeMobileApiRoutes({
    service: { config: { cookieName: 'dsh_pair' }, hasDevice: (id: string) => id === 'browser-device', touchDevice: () => true },
    apiProxy, chatWindows: new ChatWindowService(history as never),
    pendingTracker: new PendingTracker(), mobileEnterToSend: () => true,
    eventsHeartbeatMs: 1000,
  } as never)]
  const requests: string[] = []
  const errors: string[] = []
  const availability = { status: 200, archive: false, entry: Promise.withResolvers<void>() }
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (path === '/favicon.ico') { res.writeHead(204).end(); return }
    requests.push(path)
    if (['/m/api/mobile.readChat', '/m/api/mobile.sessionState', '/m/api/session.history'].includes(path)) {
      await availability.entry.promise
    }
    if (path.startsWith('/m/api/') && availability.status !== 200) {
      res.writeHead(availability.status, { 'content-type': 'application/json' }).end('{}')
      return
    }
    const route = routes.find(r => r.kind === 'exact' && r.path === path)
      ?? routes.find(r => r.kind === 'prefix' && path.startsWith(r.path))
    if (!route) { res.writeHead(404).end(); return }
    try {
      await route.handler(req, res)
    } catch (error) {
      errors.push(path + ' ' + String(error))
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  return { server, requests, errors, sent, user, append, receivers, events, availability, archived, seedMixedHistory, created, starts }
}

it.runIf(process.env.PALM_PLAYWRIGHT)('serves and exercises the production mobile client over local HTTP, RPC and SSE', async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.PALM_PLAYWRIGHT!)
  const root = mkdtempSync(join(tmpdir(), 'palm-browser-'))
  const output = process.env.PALM_BROWSER_OUT ?? root
  mkdirSync(output, { recursive: true })
  vi.stubEnv('DSH_HOME', root)
  resetLogPathCache()
  const host = fixture(root)
  host.server.listen(0, '127.0.0.1')
  await once(host.server, 'listening')
  const origin = 'http://127.0.0.1:' + (host.server.address() as { port: number }).port
  const url = (id: string) => origin + '/m/?workspace=' + workspace + '&session=' + id
  let browser: any
  let page: any
  try {
    browser = await chromium.launch({ executablePath: process.env.PALM_CHROMIUM, headless: true })
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, colorScheme: 'light',
    })
    await context.addCookies([{ name: 'dsh_pair', value: 'browser-device', url: origin }])
    page = await context.newPage()
    page.setDefaultTimeout(7_000)
    page.on('pageerror', (error: Error) => host.errors.push(error.message))
    page.on('console', (msg: any) => {
      if (msg.text().startsWith('Failed to load resource') && /ERR_INTERNET_DISCONNECTED|status of (403|503)/.test(msg.text())) return
      if (msg.type() === 'error') host.errors.push(msg.text().slice(0, 240))
      if (msg.type() === 'error' || msg.type() === 'warning') console.log(msg.type(), msg.text().slice(0, 230))
    })
    await page.goto(origin + '/m/offline.html')
    const missingIcons = () => page.evaluate(() => Array.from(new Set([...document.querySelectorAll<HTMLElement>('.skin-icon[data-icon]')].flatMap(icon => {
      const box = icon.getBoundingClientRect()
      const owner = icon.closest('button, [role="button"]') as HTMLElement | null
      if (!owner || !icon.getClientRects().length || !icon.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        || (box.width > 0 && box.height > 0)) return []
      return [owner.className + ' / ' + icon.dataset.icon]
    }))))
    await page.evaluate((id: string) => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('dsh-palm', 2)
      open.onupgradeneeded = () => {
        open.result.createObjectStore('outbox', { keyPath: 'id' }).put({
          id: 'old', sessionId: 'legacy', text: 'pending confirmation', queuedAt: 1, sending: true,
        })
        const history = open.result.createObjectStore('history', { keyPath: 'key' })
        history.put({
          key: 'legacy', savedAt: Date.now(), v: 3, page: { rows: [{ id: 'u1', kind: 'user', seq: 1, time: 1, text: 'old' }], maxSeq: 1 },
        })
        const rows = Array.from({ length: 16 }, (_, i) => ({
          id: 'stale-' + i, kind: 'user', seq: i + 1, time: 1 + i, text: '过期片段 ' + (i + 1),
        }))
        history.put({ key: id, savedAt: Date.now(), v: 3, page: { rows, maxSeq: 16, hasMore: false } })
      }
      open.onerror = () => reject(open.error)
      open.onsuccess = () => { open.result.close(); resolve() }
    }), first)
    try {
      await page.goto(url(first))
      await page.getByText('过期片段 16', { exact: true }).waitFor()
    } finally {
      host.availability.entry.resolve()
    }
    await page.getByText(/样本行 520/).waitFor()
    expect(await page.evaluate(() => performance.getEntriesByType('resource').filter(entry =>
      new URL(entry.name).pathname === '/m/mobile.js').length)).toBe(1)
    expect(await page.getByText(/过期片段/).count()).toBe(0)
    await expect.poll(() => page.locator('h1.mobile-title').textContent()).toBe('长会话浏览测试')
    await page.waitForTimeout(1100)
    await page.screenshot({ path: join(output, 'entry.png') })
    expect(await missingIcons()).toEqual([])
    const inspect = async () => await page.locator('.chat-scroll').evaluate((el: HTMLElement) => {
      const view = el.getBoundingClientRect()
      const nodes = [...el.querySelectorAll<HTMLElement>('[data-row-key]')]
      const visible = nodes.filter(node => {
        const rect = node.getBoundingClientRect()
        return rect.bottom > view.top + 3 && rect.top < view.bottom - 3
      })
      const top = visible[0]
      return {
        count: nodes.length, unique: new Set(nodes.map(n => n.dataset.rowKey)).size,
        first: nodes[0]?.dataset.rowKey, last: nodes.at(-1)?.dataset.rowKey,
        anchor: top?.dataset.rowKey, anchorTop: top?.getBoundingClientRect().top,
        firstTop: nodes[0]!.getBoundingClientRect().top + el.scrollTop,
        visible: visible.length, height: el.scrollHeight, y: el.scrollTop,
        gap: el.scrollHeight - el.scrollTop - el.clientHeight,
        overflow: Math.max(el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - window.innerWidth),
      }
    })
    const assertPainted = async (where: string) => {
      const info = await inspect()
      console.log(where, JSON.stringify(info))
      expect(info.visible, where).toBeGreaterThan(0)
      expect(info.unique).toBe(info.count)
      expect(info.count).toBeLessThanOrEqual(96)
      expect(info.overflow).toBeLessThanOrEqual(1)
      return info
    }
    const move = async (fraction: number) => {
      const delta = await page.locator('.chat-scroll').evaluate((el: HTMLElement, f: number) =>
        (el.scrollHeight - el.clientHeight) * f - el.scrollTop, fraction)
      await page.mouse.move(165, 390)
      await page.mouse.wheel(0, delta)
      await page.waitForTimeout(210)
    }
    const initial = await assertPainted('entry')
    expect(initial.gap).toBeLessThanOrEqual(2)
    const database = async () => await page.evaluate(async () => await new Promise<any>((resolve, reject) => {
      const open = indexedDB.open('dsh-palm')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction(['outbox', 'history'])
        const drafts = tx.objectStore('outbox').getAll()
        const histories = tx.objectStore('history').getAll()
        tx.oncomplete = () => {
          resolve({ version: db.version, drafts: drafts.result,
            pages: histories.result.map(row => ({ id: row.key, count: row.page.rows.length, minSeq: row.page.rows[0]?.seq,
              maxSeq: row.page.maxSeq, more: row.page.hasMore, saved: row.savedAt })) })
          db.close()
        }
      }
    }))
    const persisted = await database()
    expect(persisted.version).toBe(3)
    expect(persisted.pages).toContainEqual(expect.objectContaining({ id: 'legacy', count: 1 }))
    expect(persisted.pages).toContainEqual(expect.objectContaining({ id: first, more: true }))
    expect(persisted.pages.find((page: any) => page.id === first).minSeq).toBeGreaterThan(400)
    expect(persisted.drafts).toMatchObject([{ id: 'old', sending: true }])
    expect(host.sent).toEqual([])
    const older = page.locator('.chat-load-older')
    // A keyboard, scrollbar or assistive scroll does not have a wheel/touch prelude.
    await page.locator('.chat-scroll').evaluate((el: HTMLElement) => { el.scrollTop = Math.round(el.scrollHeight * 0.4) })
    await page.waitForTimeout(600)
    const reading = await assertPainted('before keyboard prepend')
    expect(reading.gap).toBeGreaterThan(160)
    await older.dispatchEvent('click')
    await expect.poll(async () => (await inspect()).height).toBeGreaterThan(reading.height)
    await page.waitForTimeout(900)
    const row = await page.locator('[data-row-key="' + reading.anchor + '"]').boundingBox()
    expect(Math.abs((row?.y ?? Infinity) - reading.anchorTop)).toBeLessThanOrEqual(3)
    const anchorDrift: number[] = []
    for (let i = 0; i < 8; i++) {
      const before = await assertPainted('older ' + i)
      if (!await older.count()) break
      // Reaching the top auto-fetches. Also exercise the manual handler without
      // scrolling to the button, which would issue an extra automatic prepend.
      const manual = i === 3 || i === 6
      if (manual) {
        await older.dispatchEvent('click')
        await page.waitForTimeout(250)
      } else {
        await move(0)
        if ((await inspect()).first === before.first) {
          await older.click()
          await page.waitForTimeout(250)
        }
      }
      expect((await inspect()).first).not.toBe(before.first)
      const held = await page.locator('[data-row-key="' + (manual ? before.anchor : before.first) + '"]').boundingBox()
      anchorDrift.push(held ? Math.round(held.y - (manual ? before.anchorTop : before.firstTop)) : Infinity)
    }
    console.log('prepend anchor drift in px', anchorDrift)
    await move(0)
    await page.screenshot({ path: join(output, 'start.png') })
    const start = await assertPainted('start')
    expect(Number(start.first.split('-u').at(-1))).toBeLessThan(360)
    for (const fraction of [0.15, 0.72, 0.47, 0.95, 1, 0.06, 0.5]) {
      await move(fraction)
      await assertPainted('seek ' + fraction)
    }
    await page.screenshot({ path: join(output, 'middle.png') })
    await move(1)
    const bottom = await assertPainted('back to tail')
    expect(bottom.last).toBe(initial.last)
    expect(bottom.gap).toBeLessThanOrEqual(2)

    // Native touch sequence with momentum, then the actual return-to-latest button.
    const touch = await context.newCDPSession(page)
    for (let i = 0; i <= 10; i++) {
      await touch.send('Input.dispatchTouchEvent', {
        type: i ? 'touchMove' : 'touchStart', touchPoints: [{ x: 180, y: 200 + i * 36 }],
      })
      await page.waitForTimeout(25)
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await page.waitForTimeout(600)
    expect((await assertPainted('touch scroll')).gap).toBeGreaterThan(160)
    await page.getByRole('button', { name: '回到最新消息' }).tap()
    await expect.poll(async () => (await inspect()).gap).toBeLessThanOrEqual(2)
    await touch.detach()
    expect(anchorDrift.length).toBeGreaterThan(0)
    expect(Math.max(...anchorDrift.map(Math.abs))).toBeLessThanOrEqual(3)
    // Row 371 has event id 372, since the session header is event 1.
    expect(await page.locator('[data-message-id="browser-long-u372"]').count()).toBe(0)
    await page.getByRole('button', { name: '更多', exact: true }).click()
    await page.getByRole('menuitem', { name: /在本会话内搜索/ }).click()
    const search = page.getByPlaceholder('搜索本会话…')
    const activeRow = async () => await page.evaluate(() => {
      const mark = document.querySelector('.chat-search-mark-active')
      const rect = mark?.getBoundingClientRect()
      const view = document.querySelector('.chat-scroll')?.getBoundingClientRect()
      if (!mark || !rect || !view || rect.top < view.top || rect.bottom > view.bottom) return ''
      return mark.closest('[data-message-id]')?.getAttribute('data-message-id')
    })
    await search.fill('371')
    await expect.poll(activeRow, { timeout: 4000 }).toBe('browser-long-u372')
    await search.fill('跨页关键词')
    await expect.poll(() => page.locator('.chat-search-count').textContent()).toMatch(/^1\/2\+?$/)
    await page.getByRole('button', { name: '下一个' }).click()
    await expect.poll(activeRow, { timeout: 4000 }).toBe('browser-long-u511')
    await assertPainted('search next')
    await page.getByRole('button', { name: '上一个' }).click()
    await expect.poll(activeRow, { timeout: 4000 }).toBe('browser-long-u372')
    await assertPainted('search previous')
    await page.screenshot({ path: join(output, 'search.png') })
    await page.getByRole('button', { name: '关闭搜索' }).click()
    await move(1)
    expect(host.receivers.size).toBeGreaterThan(0)
    host.user(first, '实时追加样本', true)
    await page.getByText('实时追加样本', { exact: true }).waitFor()
    await page.waitForTimeout(550)
    expect((await assertPainted('stream')).gap).toBeLessThanOrEqual(3)
    console.log('DB', JSON.stringify(await database()))
    expect((await database()).pages).toContainEqual(expect.objectContaining({ id: first, count: 120, more: true }))
    const answer = '手机端回归结论\n\n| 项目 | 状态 |\n| --- | --- |\n| 缓存\\|历史 | 正常 |\n\n```ts\nconst value = "' + 'flow'.repeat(40) + '"\n```'
    host.append(first, 'turn/start', { turn: 1 }, true)
    host.append(first, 'assistant/chunk', { turn: 1, step: 0, chunk: { type: 'text-delta', index: 0, text: '手机端回归' } }, true)
    await page.getByText('手机端回归', { exact: true }).waitFor()
    host.append(first, 'assistant/message', {
      turn: 1, step: 0, message: { id: 'answer-1', role: 'assistant', content: [{ type: 'text', text: answer }] },
    }, true)
    host.append(first, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, true)
    await page.getByText('缓存|历史', { exact: true }).waitFor()
    expect(await page.locator('.chat-scroll table td').count()).toBe(2)
    for (const width of [320, 390, 430]) {
      await page.setViewportSize({ width, height: width === 320 ? 665 : 844 })
      await page.emulateMedia({ colorScheme: width === 430 ? 'dark' : 'light' })
      await page.waitForTimeout(300)
      await assertPainted('markdown ' + width)
      await page.screenshot({ path: join(output, 'reply-' + width + '.png') })
    }
    await page.getByRole('button', { name: '会话抽屉' }).click()
    await page.getByText('短会话浏览测试', { exact: true }).first().click()
    await page.getByText('离线也能看见我', { exact: true }).waitFor()
    await expect.poll(() => page.locator('h1.mobile-title').textContent()).toBe('短会话浏览测试')
    await page.waitForTimeout(550)
    expect(await page.getByText('实时追加样本').count()).toBe(0)
    expect((await inspect()).count).toBe(1)
    expect(new URL(page.url()).searchParams.get('session')).toBe(second)
    expect((await database()).pages).toContainEqual(expect.objectContaining({ id: second, count: 1 }))
    await page.getByRole('button', { name: '会话抽屉' }).click()
    const from = page.locator('.palm-drawer-row-current').filter({ hasText: '短会话浏览测试' }).first()
    expect(await missingIcons()).toEqual([])
    await from.hover()
    await page.mouse.down()
    try { await page.getByText('重命名', { exact: true }).waitFor() } finally { await page.mouse.up() }
    await page.getByText('重命名', { exact: true }).click()
    await page.getByLabel('新的会话名').fill('已重命名的会话')
    await page.getByText('保存', { exact: true }).click()
    await expect.poll(() => page.locator('h1.mobile-title').textContent()).toBe('已重命名的会话')
    await page.locator('.palm-drawer-row-current').filter({ hasText: '已重命名的会话' }).first().click()
    await page.locator('.palm-drawer-row-current').waitFor({ state: 'hidden' })
    host.user(second, '切换会话后实时收到的消息', true)
    await page.getByText('切换会话后实时收到的消息', { exact: true }).waitFor()
    await expect.poll(async () => page.evaluate((id: string) => localStorage.getItem('dsh-palm.chat-cache.v1.' + id), second))
      .toContain('切换会话后实时收到的消息')
    await context.setOffline(true)
    await page.locator('.chat-offline-banner[data-state=off]').waitFor()
    await page.locator('textarea').first().fill('草稿与补发验证')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(async () => (await database()).drafts.length).toBe(2)
    const draft = (await database()).drafts.find((entry: any) => entry.sessionId === second)
    expect(draft.text).toBe('草稿与补发验证')
    expect(host.sent).toEqual([])
    // The host accepts the send, but the first response loses its receipt on the way back.
    let lost = false
    let verified = false
    const delayedReceipt = async (route: any) => {
      if (route.request().postDataJSON().payload?.requestId !== draft.id) return route.continue()
      const frame = await (await route.fetch()).json()
      verified = frame.result?.value?.accepted === true
      await route.fulfill({ json: { ...frame, result: { ok: true, value: { accepted: false } } } })
    }
    await page.route('**/m/api/session.deliveryCheck', delayedReceipt)
    await page.route('**/m/api/session.prompt', async (route: any) => {
      const response = await route.fetch()
      const frame = await response.json()
      lost = frame.result?.value?.accepted === true
      await route.fulfill({ json: { ...frame, result: { ok: true, value: {} } } })
    }, { times: 1 })
    await context.setOffline(false)
    await expect.poll(() => host.sent.length, { timeout: 10_000 }).toBe(1)
    expect(host.sent[0]).toMatchObject({ sessionId: second, requestId: draft.id, content: [{ text: draft.text }] })
    const review = page.getByRole('group', { name: '核实离线消息' })
    await review.waitFor()
    expect(verified).toBe(true)
    expect((await database()).drafts.find((row: any) => row.id === draft.id)?.sending).toBe(true)
    expect(lost).toBe(true)
    await context.setOffline(true)
    await page.locator('.chat-offline-banner[data-state=off]').waitFor()
    await page.unroute('**/m/api/session.deliveryCheck', delayedReceipt)
    await context.setOffline(false)
    await expect.poll(async () => (await database()).drafts.length).toBe(1)
    await review.waitFor({ state: 'hidden' })
    expect(host.requests.filter(path => path === '/m/api/session.prompt')).toHaveLength(1)
    expect((await database()).drafts[0].sending).toBe(true)
    await page.waitForTimeout(500)
    expect(host.sent).toHaveLength(1)
    await page.evaluate((sessionId: string) => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('dsh-palm')
      open.onsuccess = () => {
        const tx = open.result.transaction('outbox', 'readwrite')
        tx.objectStore('outbox').put({ id: 'archiving', text: 'pending', sessionId, queuedAt: 2, sending: true })
        tx.oncomplete = () => { open.result.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    }), first)
    expect((await database()).drafts.length).toBe(2)
    await page.getByRole('button', { name: '会话抽屉' }).click()
    const remove = page.locator('.palm-drawer-row').filter({ hasText: '长会话浏览测试' }).first()
    const confirmRemoval = async (target: any) => {
      await target.hover()
      await page.mouse.down()
      try { await page.getByText('删除', { exact: true }).waitFor() } finally { await page.mouse.up() }
      await page.getByText('删除', { exact: true }).click()
      await page.getByRole('group', { name: '确认删除会话' }).getByText('删除', { exact: true }).click()
    }
    await confirmRemoval(remove)
    await page.getByText(/未确认删除/).first().waitFor()
    expect(await remove.count()).toBe(1)
    expect((await database()).drafts.length).toBe(2)
    expect((await database()).pages.some((entry: any) => entry.id === first)).toBe(true)
    host.availability.archive = true
    await confirmRemoval(remove)
    await expect.poll(() => host.archived.has(first)).toBe(true)
    await remove.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await database()).drafts.map((row: any) => row.id)).toEqual(['old'])
    await expect.poll(async () => (await database()).pages.map((row: any) => row.id).sort()).toEqual([second, 'legacy'])
    expect(await page.evaluate((id: string) => localStorage.getItem('dsh-palm.chat-cache.v1.' + id), first)).toBeNull()
    await page.locator('.palm-drawer-row-current').filter({ hasText: '已重命名的会话' }).first().click()
    await page.locator('.palm-drawer-row-current').waitFor({ state: 'hidden' })
    expect(host.sent).toHaveLength(1)
    // One cache may be unavailable, expired, over quota or pruned independently of the other.
    host.availability.status = 503
    await page.goto(origin + '/m/offline.html')
    const key = 'dsh-palm.chat-cache.v1.' + second
    const backup = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('dsh-palm.chat-cache.')))
    expect(backup.find(([k]: string[]) => k === key)).toBeDefined()
    const stamp = (await database()).pages.find((entry: any) => entry.id === second).saved
    await page.evaluate((items: string[][]) => items.forEach(([k]) => localStorage.removeItem(k!)), backup)
    await page.evaluate(() => { localStorage.setItem('dsh.palm.skin', 'nocturne') })
    await page.goto(url(second))
    await page.locator('.mobile-offline-bar').waitFor()
    await page.getByText('离线也能看见我', { exact: true }).waitFor()
    await page.waitForTimeout(650)
    expect((await database()).pages.find((entry: any) => entry.id === second).saved).toBe(stamp)
    expect(await page.evaluate((key: string) => localStorage.getItem(key), key)).toBeNull()
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
    expect(await page.locator('h1.mobile-title').textContent()).toBe('已重命名的会话')
    await page.getByText('回归测试', { exact: true }).first().waitFor()
    await assertPainted('dark offline')
    await page.screenshot({ path: join(output, 'offline-dark.png') })
    expect(new URL(page.url()).searchParams.get('session')).toBe(second)
    await page.goto(origin + '/m/offline.html')
    await page.evaluate(({ items, id }: { items: string[][]; id: string }) => new Promise<void>((resolve, reject) => {
      items.forEach(([k, v]) => localStorage.setItem(k!, v!))
      const open = indexedDB.open('dsh-palm')
      open.onsuccess = () => {
        const tx = open.result.transaction('history', 'readwrite')
        tx.objectStore('history').delete(id)
        tx.oncomplete = () => { open.result.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    }), { items: backup, id: second })
    await page.goto(url(second))
    await page.locator('.mobile-offline-bar').waitFor()
    await page.getByText('离线也能看见我', { exact: true }).waitFor()
    await page.waitForTimeout(650)
    expect((await database()).pages.some((entry: any) => entry.id === second)).toBe(false)
    expect(await page.evaluate((key: string) => localStorage.getItem(key), key)).toBe(backup.find(([k]: string[]) => k === key)[1])
    // A real offline refresh must also boot the hashed application shell via its worker.
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await context.setOffline(true)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByText('离线也能看见我', { exact: true }).waitFor()
    await page.locator('textarea').first().fill('刷新后保留的未发送草稿')
    host.user(second, '重新联网以后收到的消息')
    host.availability.status = 200
    await context.setOffline(false)
    await page.locator('.mobile-offline-bar').waitFor({ state: 'hidden' })
    await page.getByText('重新联网以后收到的消息', { exact: true }).waitFor()
    expect(await page.locator('textarea').first().inputValue()).toBe('刷新后保留的未发送草稿')
    expect(new URL(page.url()).searchParams.get('session')).toBe(second)
    host.availability.status = 403
    await page.reload()
    await page.locator('.mobile-pairCard').waitFor()
    expect(await page.getByText('离线也能看见我', { exact: true }).count()).toBe(0)
    await expect.poll(async () => (await database()).drafts.length).toBe(0)
    await expect.poll(async () => (await database()).pages.length).toBe(0)
    expect(await page.evaluate((key: string) => localStorage.getItem(key), key)).toBeNull()
    await context.close()
    // First visit: the controller is installed after this document's JS imports.
    const cold = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })
    await cold.addCookies([{ name: 'dsh_pair', value: 'browser-device', url: origin }])
    host.availability.status = 200
    page = await cold.newPage()
    page.setDefaultTimeout(6_000)
    page.on('pageerror', (error: Error) => host.errors.push(error.message))
    await page.goto(url(second))
    await page.getByText('重新联网以后收到的消息', { exact: true }).waitFor()
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await page.waitForTimeout(550)
    console.log('first visit cache', await page.evaluate(async () => {
      const names = await caches.keys()
      return (await Promise.all(names.map(async key => (await (await caches.open(key)).keys()).map(req => new URL(req.url).pathname)))).flat()
    }))
    const inspector = await cold.newCDPSession(page)
    await inspector.send('Network.clearBrowserCache')
    await cold.setOffline(true)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByText('重新联网以后收到的消息', { exact: true }).waitFor()
    await assertPainted('first visit offline')
    await page.getByText('回归测试', { exact: true }).first().waitFor()
    expect(await page.evaluate(() => Object.entries(performance.getEntriesByType('resource')).filter(([, req]) =>
      new URL(req.name).pathname.startsWith('/m/skin-assets/') && (req as PerformanceResourceTiming).decodedBodySize === 0).length)).toBe(0)
    expect(host.sent).toHaveLength(1)
    await page.goto(origin + '/m/')
    await page.getByText('重新联网以后收到的消息', { exact: true }).waitFor()
    await assertPainted('offline root relaunch')
    await page.goto(url('missing'))
    await page.getByText('无法连接到运行中的 DSH host。', { exact: true }).waitFor()
    expect(await page.locator('[data-message-id]').count()).toBe(0)
    await cold.close()
    const mixed = host.seedMixedHistory()
    const openReader = async () => {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
      await ctx.addCookies([{ name: 'dsh_pair', value: 'browser-device', url: origin }])
      const reader = await ctx.newPage()
      reader.setDefaultTimeout(7000)
      reader.on('pageerror', (error: Error) => host.errors.push(error.message))
      await reader.goto(url(mixed))
      await reader.getByText(/检查工具记录第 140 组/).waitFor()
      return reader
    }
    const keys = async (reader: any) => reader.locator('[data-message-id]').evaluateAll((rows: HTMLElement[]) =>
      rows.map(el => el.dataset.messageId))
    page = await openReader()
    const peer = await openReader()
    await page.waitForTimeout(2200)
    const settled = await keys(page)
    expect(settled.length).toBeGreaterThan(32)
    expect(new Set(settled).size).toBe(settled.length)
    expect(await keys(peer)).toEqual(settled)
    await peer.reload()
    await peer.getByText(/检查工具记录第 140 组/).waitFor()
    expect(await keys(page)).toEqual(settled)
    await page.locator('.chat-scroll').evaluate((el: HTMLElement) => { el.scrollTop = Math.round(el.scrollHeight * 0.4) })
    await page.waitForTimeout(600)
    const middle = await assertPainted('mixed before')
    expect(middle.gap).toBeGreaterThan(160)
    await page.locator('.chat-load-older').dispatchEvent('click')
    await expect.poll(async () => (await inspect()).height).toBeGreaterThan(middle.height)
    await page.waitForTimeout(900)
    const held = await page.locator('[data-row-key="' + middle.anchor + '"]').boundingBox()
    await assertPainted('mixed after')
    expect(Math.abs((held?.y ?? Infinity) - middle.anchorTop)).toBeLessThanOrEqual(3)
    await expect.poll(() => page.locator('.chat-meta-ctx').textContent()).toContain('31%')
    await page.locator('.chat-run-badge').click()
    await page.locator('.chat-subagent-row-open').filter({ hasText: '后台检查' }).click()
    await page.getByText('只读子任务结果', { exact: true }).first().waitFor()
    await expect.poll(() => page.locator('textarea').count()).toBe(0)
    await page.screenshot({ path: join(output, 'readonly.png') })
    expect(await missingIcons()).toEqual([])
    await page.getByRole('button', { name: '返回', exact: true }).first().click()
    await page.getByRole('button', { name: '会话抽屉' }).click()
    await page.getByRole('button', { name: '切换工作区' }).click()
    await page.getByLabel('搜索工作区').fill('空白工作区')
    await page.getByRole('menuitem').filter({ hasText: '空白工作区' }).click()
    const box = page.getByRole('textbox', { name: '说点什么' })
    await box.waitFor()
    await page.waitForTimeout(650)
    expect(await page.locator('[data-message-id]').count()).toBe(0)
    await box.fill('待确认的第一条消息')
    await page.reload()
    await expect.poll(() => box.inputValue()).toBe('待确认的第一条消息')
    expect(new URL(page.url()).searchParams.get('workspace')).toBe(blankSpace)
    const submitFirst = page.getByRole('button', { name: '发送', exact: true })
    await page.waitForTimeout(400)
    expect(await missingIcons()).toEqual([])
    const sendIcon = await submitFirst.locator('[data-icon="send"]').boundingBox()
    expect(sendIcon?.width).toBeGreaterThanOrEqual(14)
    expect(sendIcon?.height).toBeGreaterThanOrEqual(14)
    await page.screenshot({ path: join(output, 'empty-draft.png') })
    await submitFirst.click()
    await page.locator('.chat-composer [role="alert"]').waitFor()
    expect(await box.inputValue()).toBe('待确认的第一条消息')
    expect(host.sent).toHaveLength(1)
    await submitFirst.click()
    await page.locator('[data-message-id]').filter({ hasText: '待确认的第一条消息' }).waitFor()
    await expect.poll(() => new URL(page.url()).searchParams.get('session')).toBe(host.created[0])
    expect(host.created).toHaveLength(1)
    expect(host.starts).toHaveLength(2)
    expect(host.starts[0]!.requestId).toBeTruthy()
    expect(host.starts[1]).toEqual(host.starts[0])
    expect(host.sent).toHaveLength(2)
    expect(new URL(page.url()).searchParams.get('workspace')).toBe(blankSpace)
    expect(await page.evaluate(() => localStorage.getItem('dsh-palm.draft.v1.empty:blank-workspace'))).toBeNull()
    // The server accepted the request but the response and first delivery query were inconclusive.
    // A manual retry before background verification completes must reuse the original request.
    const priorAttempts = host.requests.filter(path => path === '/m/api/session.prompt').length
    let queried = false
    await page.route('**/m/api/session.deliveryCheck', async (route: any) => {
      const frame = await (await route.fetch()).json()
      queried = frame.result?.value?.accepted === true
      await route.fulfill({ json: { ...frame, result: { ok: true, value: { accepted: false } } } })
    }, { times: 1 })
    await page.route('**/m/api/session.prompt', async (route: any) => {
      const frame = await (await route.fetch()).json()
      await route.fulfill({ json: { ...frame, result: { ok: true, value: {} } } })
    }, { times: 1 })
    const composer = page.locator('textarea').first()
    await composer.fill('回执中断后的在线重试')
    await submitFirst.click()
    await expect.poll(() => queried).toBe(true)
    await page.waitForTimeout(1700)
    expect(await composer.inputValue()).toBe('回执中断后的在线重试')
    await submitFirst.click()
    await expect.poll(() => composer.inputValue()).toBe('')
    expect(host.requests.filter(path => path === '/m/api/session.prompt')).toHaveLength(priorAttempts + 2)
    expect(host.sent.filter((p: any) => p.content[0].text === '回执中断后的在线重试')).toHaveLength(1)
    await page.getByRole('button', { name: '会话抽屉' }).click()
    await confirmRemoval(page.locator('.palm-drawer-row-current').first())
    await expect.poll(() => host.archived.has(host.created[0]!)).toBe(true)
    await expect.poll(() => new URL(page.url()).searchParams.get('session')).toBeNull()
    await expect.poll(() => page.locator('[data-message-id]').count()).toBe(0)
    await expect.poll(async () => (await database()).pages.some((entry: any) => entry.id === host.created[0])).toBe(false)
    expect(host.errors).toEqual([])
  } catch (error) {
    console.log('requests', host.requests.slice(-30), host.errors)
    if (page) {
      console.log((await page.locator('body').innerText()).slice(0, 650))
      await page.screenshot({ path: join(output, 'failure.png') })
    }
    throw error
  } finally {
    installProjectionHost(undefined)
    await browser?.close()
    host.server.closeAllConnections()
    await new Promise<void>(resolve => host.server.close(() => resolve()))
    resetLogPathCache()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
}, 120_000)

for (const blocked of [false, true]) {
  it.runIf(process.env.PALM_PLAYWRIGHT)(`QR pairing clears the prior identity even after a database upgrade is blocked=${blocked}`, async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.PALM_PLAYWRIGHT!)
    const root = mkdtempSync(join(tmpdir(), 'palm-pair-'))
    vi.stubEnv('DSH_HOME', root)
    resetLogPathCache()
    const host = fixture(root)
    host.availability.status = 503
    host.availability.entry.resolve()
    host.server.listen(0, '127.0.0.1')
    await once(host.server, 'listening')
    const origin = 'http://127.0.0.1:' + (host.server.address() as { port: number }).port
    let browser: any
    try {
      browser = await chromium.launch({ executablePath: process.env.PALM_CHROMIUM, headless: true })
      const ctx = await browser.newContext({ serviceWorkers: 'block' })
      const old = await ctx.newPage()
      await old.goto(origin + '/m/offline.html')
      await old.evaluate((hold: boolean) => new Promise<void>((resolve, reject) => {
        localStorage.setItem('dsh-palm.draft.v1.legacy', '旧设备的草稿')
        localStorage.setItem('dsh.palm.pinnedWorkspaces', '["project:legacy"]')
        localStorage.setItem('dsh.palm.wsExpanded.v1', '["project:legacy"]')
        localStorage.setItem('dsh.palm.usageChip.v2', '旧设备用量')
        localStorage.setItem('dsh.palm.skin', 'nocturne')
        const open = indexedDB.open('dsh-palm', 2)
        open.onupgradeneeded = () => {
          open.result.createObjectStore('outbox', { keyPath: 'id' }).put({
            id: 'pending', sessionId: 'legacy', text: '不能发送旧设备的消息', queuedAt: 1,
          })
          open.result.createObjectStore('history', { keyPath: 'key' }).put({
            key: 'legacy', savedAt: Date.now(), v: 3, page: {
              rows: [{ id: 'prior', kind: 'user', seq: 1, time: 1, text: '旧设备聊天' }], maxSeq: 1,
            },
          })
        }
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          if (hold) (window as any).oldDb = open.result
          else open.result.close()
          resolve()
        }
      }), blocked)
      const page = await ctx.newPage()
      page.setDefaultTimeout(7_000)
      page.on('pageerror', (error: Error) => host.errors.push(error.message))
      await page.route('**/api/pair/accept', (route: any) => route.fulfill({ status: 200, json: {} }))
      await page.goto(origin + '/m/?pair=fixture&workspace=browser-local')
      await page.waitForURL(origin + '/m/?workspace=browser-local')
      await page.locator('.mobile-empty .mobile-error').waitFor()
      await old.close()
      await page.goto(origin + '/m/?session=legacy')
      await page.locator('.mobile-empty .mobile-error, .mobile-offline-bar').first().waitFor()
      expect(await page.getByText('旧设备聊天', { exact: true }).count()).toBe(0)
      const state = await page.evaluate(() => new Promise<Record<string, unknown>>((resolve, reject) => {
        const open = indexedDB.open('dsh-palm')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const tx = open.result.transaction(['outbox', 'history'])
          const queue = tx.objectStore('outbox').count()
          const rows = tx.objectStore('history').count()
          tx.oncomplete = () => {
            open.result.close()
            resolve({ queue: queue.result, rows: rows.result, skin: localStorage.getItem('dsh.palm.skin'),
              retained: Object.keys(localStorage).filter(k => /draft|pinned|wsExpanded|usageChip/.test(k)) })
          }
          tx.onabort = () => reject(tx.error)
        }
      }))
      expect(state).toEqual({ queue: 0, rows: 0, retained: [], skin: 'nocturne' })
      expect(host.sent).toEqual([])
      expect(host.errors).toEqual([])
    } finally {
      await browser?.close()
      host.server.closeAllConnections()
      await new Promise<void>(resolve => host.server.close(() => resolve()))
      resetLogPathCache()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  }, 35_000)
}
