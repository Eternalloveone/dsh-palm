/** Read a frozen V4 copy through mobile.readChat. Never log row contents or identifiers. */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readCopy } from '../mobile-perf/compare-transcript.mjs'
import {
  canPaintMessage, EventFolder, foldEvents, historyCursor, renderRows,
} from '../../packages/dsh-palm/src/mobile/render/messages.ts'

function requireCheck(condition, message) {
  if (!condition) throw new Error(message)
}

function visible(rows) {
  return renderRows(rows, false).filter(row => canPaintMessage(row, true, false)).map(row => {
    // The server also supplies its search index text. Only compare fields
    // shared by the wire payload and the full client fold, after JSON transport.
    const { searchText, ...message } = row
    requireCheck(searchText === undefined || typeof searchText === 'string', 'Invalid page search field')
    return message
  })
}

export async function comparePagedHistory(events, read) {
  const through = events.at(-1)?.seq
  requireCheck(Number.isSafeInteger(through) && through === events.length - 1, 'Invalid copy boundary')
  const folder = new EventFolder()
  let cursor = through + 1
  let pages = 0
  for (;;) {
    requireCheck(pages < 10_000, 'Page limit reached')
    const page = await read(pages ? { beforeSeq: cursor } : { maxRows: 16 })
    requireCheck(page?.source === 'events' && !page.stale && page.throughSeq === through
      && Array.isArray(page.rows) && typeof page.hasMore === 'boolean'
      && Number.isSafeInteger(page.maxSeq) && page.maxSeq < cursor, 'Invalid page or history cut')
    if (pages === 0) folder.seed(page.rows, page.maxSeq)
    else folder.prepend(renderRows(page.rows, false))
    pages++
    if (!page.hasMore) break
    const first = renderRows(folder.snapshot(), false)[0]
    const next = first && historyCursor(first)
    requireCheck(Number.isSafeInteger(next) && next >= 0 && next < cursor, 'Non-decreasing page cursor')
    cursor = next
  }
  const wire = rows => JSON.parse(JSON.stringify(rows))
  const expected = wire(visible(wire(foldEvents(events))))
  const actual = wire(visible(folder.snapshot()))
  let different = Math.abs(expected.length - actual.length)
  for (let i = 0; i < Math.min(expected.length, actual.length); i++) {
    if (!isDeepStrictEqual(expected[i], actual[i])) different++
  }
  const duplicates = actual.length - new Set(actual.map(row => row.id)).size
  const kinds = Object.fromEntries(['user', 'assistant', 'command']
    .map(kind => [kind, actual.filter(row => row.kind === kind).length]))
  return {
    ok: different === 0 && duplicates === 0, events: events.length, olderPages: pages - 1,
    messages: actual.length, kinds, expected: expected.length, different, duplicates,
  }
}

function inside(parent, child) {
  const part = relative(parent, child)
  return part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

export function replayInputs(dir, copies) {
  const real = realpathSync.native
  const root = real(dir)
  requireCheck(inside(real(tmpdir()), root) && copies.length > 0, 'Expected an isolated temporary replay')
  const read = name => {
    const file = join(root, name)
    requireCheck(real(file) === file && statSync(file).size < 65536, 'Invalid replay metadata')
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  const host = read('palm-host.json')
  const home = join(root, 'home')
  requireCheck(Number.isInteger(host.port) && host.port >= 1024 && host.port <= 65535
    && host.base === 'http://127.0.0.1:' + host.port && real(host.runner) === root && real(host.home) === home
    && Number.isInteger(host.pid) && host.pid > 0 && read('own.pid') === host.pid, 'Unexpected replay host')
  process.kill(host.pid, 0)
  const sessions = join(home, 'sessions')
  const seen = new Set()
  const samples = copies.map(copy => {
    const file = real(copy)
    const parts = relative(sessions, file).split(sep)
    const [, sessionId, name] = parts
    const info = statSync(file)
    requireCheck(
      inside(sessions, file) && parts.length === 3 && /^session-[a-z0-9-]+$/i.test(sessionId)
        && name === 'session.v4.jsonl.zstd' && info.isFile() && !(info.mode & 0o222) && !seen.has(sessionId),
      'Expected a unique read-only V4 replay copy',
    )
    seen.add(sessionId)
    return { file, sessionId }
  })
  const { sessionId, workspaceId } = read('qa-session.json')
  requireCheck(seen.has(sessionId) && typeof workspaceId === 'string' && workspaceId, 'Missing replay fixture')
  return { host, workspaceId, samples }
}

export async function verifyReplayMembership(call, workspaceId, samples) {
  const workspaces = await call('workspace.list')
  const owner = workspaces.items.find(item => item.workspaceId === workspaceId)
  requireCheck(samples.every(({ sessionId }) => owner?.sessionIds?.includes(sessionId)), 'Wrong replay workspace')
  const list = await call('session.list', { workspaceId })
  const listed = new Set(list.items.map(item => item.sessionId ?? item.id))
  requireCheck(samples.every(({ sessionId }) => listed.has(sessionId)), 'Incomplete replay list')
}

async function main([dir, ...copies]) {
  const { host, workspaceId, samples } = replayInputs(dir, copies)
  process.env.PALM_CANARY_PORT = String(host.port)
  const { withCanary, base } = await import('./rpc.mjs')
  requireCheck(base === host.base, 'Wrong replay port')
  await withCanary(async call => {
    await verifyReplayMembership(call, workspaceId, samples)
    for (const [index, { file, sessionId }] of samples.entries()) {
      const report = await comparePagedHistory(await readCopy(file),
        args => call('mobile.readChat', { sessionId, ...args }))
      console.log(JSON.stringify({ index, ...report }))
      if (!report.ok) process.exitCode = 1
    }
  })
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(() => {
    console.error('History comparison stopped. Check the isolated host, read-only copies and page boundaries.')
    process.exitCode = 1
  })
}
