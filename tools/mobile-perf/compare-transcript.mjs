/** Offline V4 replay. Pass explicit copies, never a home directory or a server URL.
 * Reports contain only counts, no identifiers, row data, file names or full errors. */
import { readFile, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import * as current from '../../packages/dsh-palm/src/mobile/render/messages.ts'

// Node 22 stops at the first zstd frame. Node 24 may decode the entire
// concatenation. Advance by bytes actually consumed, with one shared cap.
async function *decodedBlocks(file) {
  const bytes = await readFile(file)
  let offset = 0, remaining = 256 * 1024 * 1024
  while (offset < bytes.length) {
    if (remaining <= 0) throw new Error('Copy exceeds replay limits')
    const { engine, buffer } = zstdDecompressSync(bytes.subarray(offset), { info: true, maxOutputLength: remaining })
    if (!(engine.bytesWritten > 0 && engine.bytesWritten <= bytes.length - offset)) throw new Error('Invalid zstd frame')
    remaining -= buffer.length
    offset += engine.bytesWritten
    yield buffer
  }
}

export async function readCopy(file) {
  const info = await stat(file)
  if (!info.isFile() || !file.endsWith('.jsonl.zstd') || info.size > 64 * 1024 * 1024) {
    throw new Error('Expected a V4 copy')
  }
  const source = Readable.from(decodedBlocks(file), { objectMode: false })
  const lines = createInterface({ input: source, crlfDelay: Infinity })
  const events = []
  let header = false
  try {
    for await (const line of lines) {
      if (!line) continue
      if (events.length >= 200_000) throw new Error('Too many events')
      const event = JSON.parse(line)
      if (!header && event?.type === 'session') { header = true; continue }
      if (!header || typeof event?.type !== 'string' || event.type === 'session' || event.seq !== events.length) {
        throw new Error('Non-contiguous copy')
      }
      events.push(event)
    }
    if (!events.length) throw new Error('No events')
    return events
  } finally {
    lines.close()
    source.destroy()
  }
}

function validCursor(row, events) {
  const seq = row.historySeq
  const event = events[seq]
  if (row.kind !== 'assistant' || !Number.isSafeInteger(seq) || seq < 0 || seq > (row.startSeq ?? row.seq)
    || !['assistant/message', 'assistant/chunk', 'message/chunk', 'tool/call'].includes(event?.type)) return false
  for (const field of ['turn', 'step']) {
    if (row[field] !== undefined && event.data?.[field] !== undefined && row[field] !== event.data[field]) return false
  }
  return true
}

function compareRows(before, after, events) {
  let requestIdsAdded = 0, historyCursorsAdded = 0, changed = Math.abs(before.length - after.length)
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    const a = before[i], b = after[i]
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (isDeepStrictEqual(a[key], b[key])) continue
      if (key === 'requestId' && a[key] === undefined && typeof b[key] === 'string' && b[key]) requestIdsAdded++
      else if (key === 'historySeq' && a[key] === undefined && validCursor(b, events)) historyCursorsAdded++
      else changed++
    }
  }
  return { count: after.length, changed, requestIdsAdded, historyCursorsAdded }
}

// Independent reference for DSH's tool-result pruning. Edit the old event at
// its original time, then run the baseline fold. Do not ignore any changed
// fields on the new rows. Also report the unedited baseline for comparison.
function referenceEvents(events) {
  const result = events.slice()
  let replacements = 0
  for (const [i, event] of events.entries()) {
    const prune = events[i - 1]
    if (event.type !== 'tool/result' || prune?.type !== 'compaction/prune') continue
    const targets = prune.data?.shadowedSeqs
    const at = targets?.[0]
    const original = result[at]
    const call = original?.data?.message?.source?.callId
    const op = event.surfaceOp
    if (!Array.isArray(targets) || targets.length !== 1 || !Number.isSafeInteger(at) || at >= i
      || op?.op !== 'replace' || op.startSeq !== at || op.endSeq !== at
      || original?.type !== 'tool/result' || !call || call !== event.data?.message?.source?.callId
      || original.data.turn !== event.data.turn || original.data.step !== event.data.step) {
      throw new Error('Invalid compaction replacement')
    }
    result[at] = { ...original, data: event.data }
    result[i] = undefined
    replacements++
  }
  return { events: result.filter(Boolean), replacements }
}

export async function compareTranscript(file, baseline = current) {
  const events = await readCopy(file)
  const expected = current.foldEvents(events)
  const rendered = current.renderRows(expected)
  const control = referenceEvents(events)
  const raw = baseline.foldEvents(events)
  const previous = control.replacements ? baseline.foldEvents(control.events) : raw
  const rows = compareRows(previous, expected, events)
  const visible = compareRows(baseline.renderRows(previous), rendered, events)
  const rawVisible = baseline.renderRows(raw)
  const compaction = {
    replacements: control.replacements,
    rawRows: compareRows(raw, expected, events), rawVisible: compareRows(rawVisible, rendered, events),
    previousVisibleCount: rawVisible.length,
    visibleKinds: [rawVisible, rendered].map(list => Object.fromEntries(
      ['user', 'assistant', 'turn'].map(kind => [kind, list.filter(row => row.kind === kind).length]),
    )),
  }
  const duplicates = rendered.length - new Set(rendered.map(row => row.id)).size
  const series = []
  for (const stride of [1, 17, 137]) {
    const folder = new current.EventFolder()
    let checks = 0, repeats = 0, errors = 0
    const interval = stride * Math.max(1, Math.floor(events.length / (stride * 6)))
    for (let i = 0; i < events.length; i += stride) {
      const batch = events.slice(i, i + stride)
      const actual = folder.fold(batch)
      if (i && i % (57 * stride) === 0) {
        if (folder.fold(batch) !== actual) errors++
        repeats++
      }
      const end = i + batch.length
      if (end < events.length && end % interval === 0) {
        if (!isDeepStrictEqual(actual, current.foldEvents(events.slice(0, end)))) errors++
        checks++
      }
    }
    const last = folder.snapshot()
    if (folder.lastSeq !== events.at(-1).seq || !isDeepStrictEqual(last, expected)
      || !isDeepStrictEqual(current.renderRows(last), rendered)) errors++
    series.push({ stride, checks, repeats, errors })
  }
  return {
    events: events.length, throughSeq: events.at(-1).seq, rows, visible, compaction, duplicates, series,
    ok: rows.changed === 0 && visible.changed === 0 && duplicates === 0 && series.every(item => !item.errors),
  }
}

if (import.meta.main) {
  const [packageRoot, ...files] = process.argv.slice(2)
  if (!packageRoot || !files.length) {
    console.error('Usage: node tools/mobile-perf/compare-transcript.mjs <baseline-package> <V4-copy> [...]')
    process.exitCode = 2
  } else {
    for (const [index, file] of files.entries()) {
      try {
        const baseline = await import(pathToFileURL(join(packageRoot, 'src/mobile/render/messages.ts')).href)
        const result = await compareTranscript(file, baseline)
        console.log(JSON.stringify({ index, ...result }))
        if (!result.ok) process.exitCode = 1
      } catch (error) {
        console.error(JSON.stringify({ index, ok: false, error: error?.code ?? error?.name ?? 'read-failed' }))
        process.exitCode = 1
      }
    }
  }
}
