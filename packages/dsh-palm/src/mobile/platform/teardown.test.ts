// @vitest-environment jsdom
/**
 * Pairing teardown: every identity-scoped store is cleared from ONE call.
 *
 * The bug this pins: "remove this device" used to clear the roster cache, drafts
 * and pins only — the chat transcript cache kept its own index key and was never
 * registered, so a revoked phone could open its PWA offline and read the previous
 * identity's conversations. A teardown step failing must not stop the others.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onPairingTeardown, purgeArchivedSession, runPairingTeardown } from './teardown.ts'
import { canSkipEntryRead, noteChatSynced, resetChatSyncLedger } from '../session/chat-sync-ledger.ts'
import { loadDraft, resetArchivedSessionIdsForTest, saveDraft } from '../session/list-persist.ts'
import { readQueuedEchoes, rememberQueuedEcho } from '../session/queued-echo.ts'
import { loadPinnedSessions, togglePinnedSession, loadPinnedWorkspaces, togglePinnedWorkspace } from '../session/pins.ts'
import { recallChatSnapshot, rememberChatSnapshot, recallTurnReports, rememberTurnReports } from '../session/chat-snapshot.ts'
import { enqueuePrompt, listOutbox, resetOutboxForTest } from './offline.ts'

const CHAT_ROW = 'dsh-palm.chat-cache.v1.s1'
const CHAT_INDEX = 'dsh-palm.chat-cache.v1.index'
const QUEUED_ECHO = 'dsh.palm.queuedEcho'
const VOICE_SERVICES = 'dsh.palm.voiceServices'

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(CHAT_ROW, '{"at":1,"rows":[]}')
  localStorage.setItem(CHAT_INDEX, '[{"sessionId":"s1","at":1}]')
  localStorage.setItem(QUEUED_ECHO, '[{"sessionId":"s1","text":"hi","at":1}]')
  localStorage.setItem(VOICE_SERVICES, '[{"id":"v1","name":"x","baseURL":"u","apiKey":"k","model":"m"}]')
})

afterEach(() => {
  vi.restoreAllMocks()
  resetArchivedSessionIdsForTest()
  resetChatSyncLedger()
  resetOutboxForTest()
})

it('归档和换配对后，正文、回合卡片快照和置顶项不能串给其他身份', async () => {
  const row = { id: 't1', kind: 'turn' as const, seq: 1, turn: 1, time: 1, text: 'test' }
  for (const id of ['s1', 's2']) {
    rememberChatSnapshot(id, [row], false)
    rememberTurnReports(id, [row])
    togglePinnedSession(id)
  }
  togglePinnedWorkspace('workspace-name')
  await purgeArchivedSession('s1')
  rememberChatSnapshot('s1', [row], false)
  rememberTurnReports('s1', [row])
  expect(recallChatSnapshot('s1')).toBeUndefined()
  expect(recallTurnReports('s1', [1])).toEqual([])
  expect(recallChatSnapshot('s2')?.rows).toEqual([row])
  expect(recallTurnReports('s2', [1])).toEqual([row])
  await runPairingTeardown()
  expect(recallChatSnapshot('s2')).toBeUndefined()
  expect(recallTurnReports('s2', [1])).toEqual([])
  expect(loadPinnedWorkspaces().size).toBe(0)
  expect(loadPinnedSessions().size).toBe(0)
})

it('purges just the archived session, including unsent prompts and delayed draft writes', async () => {
  for (const sessionId of ['s1', 's2']) {
    await enqueuePrompt({ id: sessionId, text: 'hi', sessionId, queuedAt: 2 })
    noteChatSynced(sessionId)
    saveDraft(sessionId, 'draft')
    togglePinnedSession(sessionId)
  }
  rememberQueuedEcho({ sessionId: 's2', text: 'ok', at: Date.now() })
  await purgeArchivedSession('s1')
  saveDraft('s1', 'late write')
  expect(localStorage.getItem(CHAT_ROW)).toBeNull()
  expect(loadDraft('s1')).toBe('')
  expect(loadDraft('s2')).toBe('draft')
  expect([...loadPinnedSessions()]).toEqual(['s2'])
  expect(readQueuedEchoes().map(row => row.sessionId)).toEqual(['s2'])
  expect(canSkipEntryRead('s1')).toBe(false)
  expect(canSkipEntryRead('s2')).toBe(true)
  expect((await listOutbox()).map(row => row.sessionId)).toEqual(['s2'])
})

describe('runPairingTeardown', () => {
  it('clears every identity-scoped localStorage store in one call', async () => {
    noteChatSynced('s1')
    await runPairingTeardown()
    expect(canSkipEntryRead('s1')).toBe(false)
    expect(localStorage.getItem(CHAT_ROW)).toBeNull()
    expect(localStorage.getItem(CHAT_INDEX)).toBeNull()
    expect(localStorage.getItem(QUEUED_ECHO)).toBeNull()
    expect(localStorage.getItem(VOICE_SERVICES)).toBeNull()
  })

  it('keeps going when one step throws', async () => {
    const boom = new Error('boom')
    const unregister = onPairingTeardown(() => { throw boom })
    const after = vi.fn()
    const unregisterAfter = onPairingTeardown(after)
    const { failed } = await runPairingTeardown()
    expect(failed).toContain('boom')
    expect(after).toHaveBeenCalledOnce()
    // The built-ins still ran after the throwing step.
    expect(localStorage.getItem(CHAT_ROW)).toBeNull()
    unregister()
    unregisterAfter()
  })

  it('stops running an unregistered step', async () => {
    const step = vi.fn()
    const unregister = onPairingTeardown(step)
    unregister()
    await runPairingTeardown()
    expect(step).not.toHaveBeenCalled()
  })

  it('is safe without IndexedDB (history/outbox steps degrade, others still clear)', async () => {
    const { failed } = await runPairingTeardown()
    // jsdom has no IndexedDB; whatever the two IDB steps report, the
    // localStorage clears above must have happened.
    expect(Array.isArray(failed)).toBe(true)
    expect(localStorage.getItem(CHAT_ROW)).toBeNull()
  })
})
