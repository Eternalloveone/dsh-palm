import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { listCommands } from '../data/settings.ts'
import { readDraft, subscribeDraft } from '../views/chat/hooks/use-chat-draft.ts'
import { useSessionState } from '../views/chat/hooks/use-session-scope.ts'

/** Share one in-flight request across the sheet and inline suggestions for this visit. */
export function useCommands(id: string, open: boolean) {
  const typing = useSyncExternalStore(useCallback(fn => subscribeDraft(id, fn), [id]), () => readDraft(id).startsWith('/'))
  const [commands, setCommands] = useSessionState<Awaited<ReturnType<typeof listCommands>> | undefined>(id, undefined)
  const [failed, setFailed] = useSessionState(id, false)
  const visit = useMemo(() => ({ active: false, pending: false }), [id])
  const load = useCallback(() => {
    if (visit.pending) return
    visit.pending = true
    setFailed(false)
    void listCommands(id).then(
      rows => { if (visit.active) setCommands(rows) },
      () => { if (visit.active) setFailed(true) },
    ).finally(() => { visit.pending = false })
  }, [id, visit, setCommands, setFailed])
  useEffect(() => {
    visit.active = true
    return () => { visit.active = false }
  }, [visit])
  const visible = open || typing
  useEffect(() => { if (visible) load() }, [visible, load])
  return { commands, retry: failed ? load : undefined }
}
