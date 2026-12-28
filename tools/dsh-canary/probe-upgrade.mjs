/** Upgrade and roll back two trusted local archives in a new synthetic 0.3 home.
 * One browser context and origin must survive all restarts. No live-server option. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { withFixture } from './local-fixture.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const palm = '@eternalloveone/dsh-palm'

export function upgradeInputs(directory, previous, next) {
  const root = realpathSync.native(directory)
  const home = join(root, 'home')
  const qa = read(join(root, 'qa-session.json'))
  assert.equal(qa.kind, 'palm-synthetic-v1')
  assert.equal(qa.sdk, '0.3.0-rc.5')
  assert.equal(read(join(root, 'node_modules/@deepseek-ai/dsh/package.json')).version, qa.sdk)
  assert.equal(qa.work, join(root, 'qa-notes'))
  assert.equal(realpathSync.native(home), home)
  for (const path of ['palm-host.json', 'home/profiles', 'home/dsh-palm-devices.json', 'upgrade-results.json']) {
    assert.ok(!existsSync(join(root, path)), 'Use a fresh, never-started fixture')
  }
  const [before, after] = [previous, next].map(file => {
    const path = realpathSync.native(file)
    assert.ok(path.endsWith('.tgz') && statSync(path).isFile(), 'Expected a local .tgz')
    return path
  })
  assert.notEqual(before, after, 'Use distinct baseline and candidate archives')
  return { root, home, qa, before, after }
}

async function testProfile({ root, home, before, after }) {
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = String(reservation.address().port)
  await new Promise(resolve => reservation.close(resolve))
  // Only the disposable plugin profile changes its archive and lockfile.
  const env = {
    ...process.env, CI: '1', pnpm_config_frozen_lockfile: 'false',
    DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'),
  }
  delete env.PALM_PAIR
  const run = async (name, args = []) => {
    const child = spawn('pwsh', [
      '-NoProfile', '-File', join(import.meta.dirname, name + '.ps1'), '-Canary', root, ...args,
    ], { env, windowsHide: true, stdio: 'ignore' })
    const [code] = await once(child, 'exit')
    assert.equal(code, 0, name + ' failed, check the disposable fixture logs')
  }
  let active = false
  const stop = async () => {
    if (active) await run('stop')
    active = false
  }
  const start = async file => {
    await run('start', ['-PalmArchive', file, '-Port', port])
    active = true
    const pkg = read(join(home, 'profiles/web/node_modules', palm, 'package.json'))
    assert.equal(pkg.name, palm)
    return pkg.version
  }
  const replace = async file => {
    await stop()
    try {
      return await start(file)
    } catch (error) {
      // Keep the pairing endpoint available for withFixture's finally.
      if (!active && file === after) await start(before)
      throw error
    }
  }
  const report = { sdk: read(join(root, 'qa-session.json')).sdk, steps: [] }
  try {
    report.previous = await start(before)
    await withFixture(root, async (call, { fixture, base, deviceId }) => {
      await checkBrowser({
        fixture, base, deviceId, report, call,
        upgrade: async () => {
          report.candidate = await replace(after)
          assert.notEqual(report.candidate, report.previous)
          assert.equal(report.candidate, read(join(import.meta.dirname, '../../packages/dsh-palm/package.json')).version)
        },
        rollback: async () => assert.equal(await replace(before), report.previous),
      })
    })
    assert.equal(Object.keys(read(join(home, 'dsh-palm-devices.json'))).length, 0, 'Device not revoked')
  } finally {
    await stop()
  }
  writeFileSync(join(root, 'upgrade-results.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log('PASS', report.previous, '→', report.candidate, '→', report.previous, report.steps.length, 'checks')
}

async function checkBrowser({ fixture, base, deviceId, report, call, upgrade, rollback }) {
  const { sessionId, shortId, workspaceId } = fixture
  const url = id => base + '/m/?workspace=' + encodeURIComponent(workspaceId) + '&session=' + encodeURIComponent(id)
  const entry = async () => {
    const res = await fetch(base + '/m/', { redirect: 'error', signal: AbortSignal.timeout(10_000) })
    assert.ok(res.ok)
    const src = (await res.text()).match(/src="(\/m\/mobile\.js\?v=[a-f0-9]+)"/)?.[1]
    assert.ok(src, 'Missing versioned entry')
    return base + src
  }
  const { launchBrowser } = await import('../lib/mobile-browser.mjs')
  const browser = await launchBrowser()
  try {
    const ctx = await browser.newContext({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })
    await ctx.addCookies([{ name: 'dsh_pair', value: deviceId, url: base }])
    const page = await ctx.newPage()
    page.setDefaultTimeout(15_000)
    let errors = 0
    let sends = 0
    page.on('pageerror', () => { errors++ })
    page.on('request', req => { if (req.url().includes('/m/api/session.prompt')) sends++ })
    const input = page.locator('textarea.chat-input')
    const reload = () => page.reload({ waitUntil: 'domcontentloaded' })
    const check = async (step, src, id, draft, offline = false) => {
      await input.waitFor()
      await page.waitForFunction(text => !!navigator.serviceWorker.controller
        && document.querySelectorAll('[data-message-id]').length > 2
        && document.querySelector('textarea.chat-input')?.value === text, draft)
      await page.locator('.mobile-offline-bar').waitFor({ state: offline ? 'visible' : 'hidden' })
      const stats = await page.evaluate(entry => {
        const ids = [...document.querySelectorAll('[data-message-id]')].map(row => row.dataset.messageId)
        const scripts = [...document.scripts].filter(item => item.src.includes('/m/mobile.js?'))
        return {
          rows: ids.length, duplicates: ids.length - new Set(ids).size,
          currentEntry: scripts.length === 1 && scripts[0].src === entry,
        }
      }, src)
      assert.ok(stats.rows > 2 && stats.duplicates === 0 && stats.currentEntry, step)
      assert.equal(new URL(page.url()).searchParams.get('session'), id, step)
      assert.ok((await ctx.cookies(base)).some(c => c.name === 'dsh_pair' && c.value === deviceId), 'Lost pairing')
      assert.equal(await input.inputValue(), draft, step)
      report.steps.push({ step, offline, ...stats })
      console.log('PASS', step)
    }
    const oldEntry = await entry()
    const draft = '升级检查，尚未发送'
    await page.goto(url(shortId), { waitUntil: 'domcontentloaded' })
    await check('baseline', oldEntry, shortId, '')
    await input.fill(draft)
    // The released 2.1.0 client saves after a debounce. Observe the stored value.
    await page.waitForFunction(({ id, text }) =>
      JSON.parse(localStorage.getItem('dsh-palm.draft.v1.' + id) ?? '{}').v === text, { id: shortId, text: draft })
    await reload()
    await check('saved-draft', oldEntry, shortId, draft)
    await upgrade()
    const newEntry = await entry()
    assert.notEqual(newEntry, oldEntry)
    await reload()
    await check('upgrade', newEntry, shortId, draft)
    await call('mobile.sessionState', { sessionId: shortId, maxRows: 16 })
    await page.goto(url(sessionId), { waitUntil: 'domcontentloaded' })
    await check('switch', newEntry, sessionId, '')
    await page.goto(url(shortId), { waitUntil: 'domcontentloaded' })
    await check('return', newEntry, shortId, draft)
    const edited = draft + '，已修改'
    await input.fill(edited)
    await reload()
    await check('immediate-reload', newEntry, shortId, edited)
    await ctx.setOffline(true)
    await reload()
    await check('offline', newEntry, shortId, edited, true)
    await ctx.setOffline(false)
    await check('online', newEntry, shortId, edited)
    await rollback()
    assert.equal(await entry(), oldEntry)
    await reload()
    await check('rollback', oldEntry, shortId, edited)
    await call('session.list', { workspaceId })
    assert.equal(sends, 0)
    assert.equal(errors, 0)
    Object.assign(report, { sends, errors })
  } finally {
    await browser.close()
  }
}

if (import.meta.main) {
  const [dir, previous, candidate] = process.argv.slice(2)
  assert.ok(dir && previous && candidate && process.argv.length === 5,
    'Usage: node tools/dsh-canary/probe-upgrade.mjs <fresh 0.3 fixture> <previous.tgz> <candidate.tgz>')
  await testProfile(upgradeInputs(dir, previous, candidate))
}
