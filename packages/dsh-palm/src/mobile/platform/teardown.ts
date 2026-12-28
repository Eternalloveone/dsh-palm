/** One failed cleanup must not stop other stores being cleared on unpair. */
import { dropAllChatCaches, dropChatCache } from '../session/chat-cache.ts'
import { bustChatSync, resetChatSyncLedger } from '../session/chat-sync-ledger.ts'
import { clearFinishedRuns, forgetFinishedRun } from '../session/recent-finished.ts'
import { clearQueuedEchoes, forgetQueuedEcho } from '../session/queued-echo.ts'
import { clearPins, loadPinnedSessions, togglePinnedSession } from '../session/pins.ts'
import { clearChatSnapshots, clearTurnReportCache, forgetChatSnapshot } from '../session/chat-snapshot.ts'
import { markDatabaseForReset } from './palm-db.ts'
import { dropOutbox, removeOutboxForSession } from './offline.ts'
import { clearVoiceServices } from './voice-services.ts'
import { clearPairingCaches, dropSessionFromCaches } from '../session/list-persist.ts'
import { clearHistoryCache } from '../session/history-cache.ts'

/** Run only once the host acknowledges deletion. Never clear another session. */
export async function purgeArchivedSession(sessionId: string): Promise<void> {
  dropSessionFromCaches(sessionId)
  bustChatSync(sessionId)
  dropChatCache(sessionId)
  forgetChatSnapshot(sessionId)
  forgetFinishedRun(sessionId)
  forgetQueuedEcho(sessionId)
  if (loadPinnedSessions().has(sessionId)) togglePinnedSession(sessionId)
  await Promise.all([removeOutboxForSession(sessionId), clearHistoryCache(sessionId)])
}

/** One teardown step (sync or async). */
export type PairingTeardown = () => void | Promise<void>

const registered = new Set<PairingTeardown>()

export function onPairingTeardown(step: PairingTeardown): () => void {
  registered.add(step)
  return () => { registered.delete(step) }
}

const BUILTIN: readonly PairingTeardown[] = [
  markDatabaseForReset, resetChatSyncLedger, clearChatSnapshots, clearTurnReportCache,
  dropAllChatCaches, () => clearHistoryCache(), clearFinishedRuns, clearQueuedEchoes,
  dropOutbox, clearVoiceServices, clearPins, clearPairingCaches,
]

export async function runPairingTeardown(): Promise<{ failed: string[] }> {
  const failed: string[] = []
  // Invalidate pending sends and clear synchronous stores before the first IDB wait.
  const run = async (step: PairingTeardown): Promise<void> => {
    try {
      await step()
    } catch (error) {
      failed.push(error instanceof Error ? error.message : String(error))
    }
  }
  await Promise.all([...BUILTIN, ...registered].map(run))
  return { failed }
}

/** Manual codes and QR acceptance both establish a fresh device identity. */
export function finishPairing(path: string): void {
  void Promise.race([runPairingTeardown(), new Promise(resolve => setTimeout(resolve, 800))])
    .finally(() => window.location.replace(path))
}
