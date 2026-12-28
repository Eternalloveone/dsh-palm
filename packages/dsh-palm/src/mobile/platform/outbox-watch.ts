/** Broadcast invalidation only. Each tab reads its own committed IndexedDB state. */
export function outboxChannel(): BroadcastChannel | undefined {
  try { return new window.BroadcastChannel('dsh-palm-outbox-changed') } catch { return undefined }
}
export function notifyOutboxChanged(): void {
  const channel = outboxChannel()
  try { channel?.postMessage(null) } catch { /* refresh on focus */ }
  finally { channel?.close() }
}
