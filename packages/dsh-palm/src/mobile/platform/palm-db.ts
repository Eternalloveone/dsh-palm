// A previous tab may block the database upgrade until after pairing redirects.
// Retry the wipe before either store can be read, including the automatic outbox flush.
const RESET = 'dsh-palm.pending-reset.v1'
export function markDatabaseForReset(): void {
  try { localStorage.setItem(RESET, String(Date.now())) } catch { /* still attempt direct cleanup */ }
}
function pendingReset(): string | null {
  try { return localStorage.getItem(RESET) } catch { return null }
}

/** Both stores use the same upgrade path, whichever feature opens Palm first. */
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dsh-palm', 3)
    let blocked = false
    request.onblocked = () => {
      blocked = true
      reject(new Error('indexedDB upgrade blocked'))
    }
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'id' })
      const history = db.objectStoreNames.contains('history')
        ? request.transaction!.objectStore('history')
        : db.createObjectStore('history', { keyPath: 'key' })
      if (!history.indexNames.contains('savedAt')) history.createIndex('savedAt', 'savedAt')
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      if (blocked) db.close()
      else resolve(db)
    }
    request.onerror = () => reject(request.error ?? new Error('indexedDB open failed'))
  })
}

/** A successful request can still be rolled back. Publish its result only at commit. */
export async function palmStore<T = void>(
  name: 'outbox' | 'history',
  mode: 'readonly' | 'readwrite',
  run: (store: IDBObjectStore, result: (value: T) => void) => void,
): Promise<T> {
  const db = await openDb()
  try {
    const marker = pendingReset()
    if (marker) await new Promise<void>((resolve, reject) => {
      const reset = db.transaction(['outbox', 'history'], 'readwrite')
      reset.onabort = () => reject(reset.error ?? new Error('database reset aborted'))
      reset.oncomplete = () => {
        try { if (pendingReset() === marker) localStorage.removeItem(RESET) } catch { /* retry */ }
        resolve()
      }
      // Check again under the transaction lock in case another tab finished first.
      reset.objectStore('outbox').count().onsuccess = () => {
        if (pendingReset() !== marker) return
        reset.objectStore('outbox').clear()
        reset.objectStore('history').clear()
      }
    })
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(name, mode)
      let value: T
      tx.oncomplete = () => resolve(value)
      tx.onabort = () => reject(tx.error ?? new Error('indexedDB transaction aborted'))
      tx.onerror = () => reject(tx.error ?? new Error('indexedDB transaction failed'))
      try {
        run(tx.objectStore(name), result => { value = result })
      } catch (error) {
        tx.abort()
        reject(error)
      }
    })
  } finally {
    db.close()
  }
}
