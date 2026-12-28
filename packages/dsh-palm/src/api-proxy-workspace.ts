/** One live workspace directory per adapter, including 0.4 environment and pin frames. */
import type { WorkspaceController } from '@deepseek-ai/dsh-api-workspace-controller'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { WorkspaceView as OldWorkspaceView, SessionId } from './api-proxy-types.ts'

type WorkspaceRow = WorkspaceView & { defaultEnvironmentId?: string }
type Environment = { environmentId: string; resources: readonly { kind: string; path?: string }[] }
interface Baseline {
  items: readonly WorkspaceRow[]
  archivedSessionIds: readonly string[]
  environments?: readonly Environment[]
  pinnedSessionIds?: readonly string[]
}
type WorkspaceFrame =
  | { type: 'baseline' | 'replace'; value: Baseline }
  | { type: 'environment'; environment: Environment }
  | { type: 'environmentRemoved'; environmentId: string }
  | { type: 'upsert'; workspace: WorkspaceRow }
  | { type: 'remove'; workspaceId: string }
  | { type: 'order'; workspaceIds: readonly string[] }
  | { type: 'archived'; archivedSessionIds: readonly string[] }
  | { type: 'pinned'; pinnedSessionIds: readonly string[] }

function directories(environment: Environment): string[] {
  return [...new Set(environment.resources.flatMap(resource =>
    resource.kind === 'dir' && typeof resource.path === 'string' && resource.path.trim() ? [resource.path] : []))]
}

export interface WorkspaceListValue {
  items: OldWorkspaceView[]
  archivedSessionIds: SessionId[]
  workspaceRevision: number
  pinnedSessionIds?: string[]
  canPinSessions?: boolean
  /**
   * 归档集**最后一次变化**的时刻（0 = 还没收到 baseline，此刻的值不可信）。
   *
   * 存在的理由：这份归档集是**活的**（`workspace.follow` 一路增量维护），而手机端
   * 的花名册快照只在下一次全量枚举时才抄一份。带上变化时刻，读列表的人就能判断
   * "活值比快照新"，不必再等那一分钟（见 `host/session-roster.ts` 的
   * `readLiveArchivedIds`）。
   */
  archivedChangedAt: number
}

/**
 * workspace.list → workspace.follow 适配器。缓存随插件生命周期维护。
 */
export class WorkspaceListAdapter {
  private items: OldWorkspaceView[] = []
  private raw: WorkspaceRow[] = []
  private environments = new Map<string, string[]>()
  private pinned?: string[] | undefined
  private revision = 0
  private archivedSessionIds: SessionId[] = []
  /** 归档集最后一次变化的时刻（0 = 还没 baseline）。 */
  private archivedChangedAt = 0
  private feed?: { controller: AbortController; ready: Promise<void> } | undefined
  private disposed = false
  private failures = 0

  constructor(private readonly workspace: WorkspaceController, private readonly notify?: (revision: number) => void) {}

  /** A status probe can inspect the cache without ever treating it as a successful list. */
  peek(): WorkspaceListValue {
    return {
      items: this.items,
      workspaceRevision: this.revision,
      ...(this.pinned === undefined ? {} : {
        pinnedSessionIds: this.pinned,
        canPinSessions: typeof Reflect.get(this.workspace, 'pinSession') === 'function'
          && typeof Reflect.get(this.workspace, 'unpinSession') === 'function',
      }),
      archivedSessionIds: this.archivedSessionIds,
      archivedChangedAt: this.archivedChangedAt,
    }
  }

  /** One subscription per generation. Waiters can cancel independently. */
  async list(signal?: AbortSignal): Promise<WorkspaceListValue> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('workspace adapter disposed')
    if (!this.feed) this.subscribe()
    const ready = this.feed!.ready
    if (!signal) await ready
    else {
      const cancelled = Promise.withResolvers<never>()
      const onAbort = () => cancelled.reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      try { await Promise.race([ready, cancelled.promise]) }
      finally { signal.removeEventListener('abort', onAbort) }
      signal.throwIfAborted()
    }
    if (this.disposed) throw new Error('workspace adapter disposed')
    return this.peek()
  }

  private subscribe(): void {
    const controller = new AbortController()
    const { signal } = controller
    const ready = Promise.withResolvers<void>()
    const feed = { controller, ready: ready.promise }
    this.feed = feed
    // Follow may never yield. A fresh list must still be able to try again.
    const timer = setTimeout(() => controller.abort(new Error('workspace baseline timed out')), 8_000)
    const stop = () => {
      clearTimeout(timer)
      if (this.feed === feed) this.feed = undefined
      ready.reject(signal.reason)
    }
    signal.addEventListener('abort', stop, { once: true })
    const delay = this.failures ? Math.min(2000, 100 * 2 ** Math.min(5, this.failures - 1)) : 0
    const run = async (): Promise<void> => {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      signal.throwIfAborted()
      await this.watch(signal, () => {
        clearTimeout(timer)
        this.failures = 0
        ready.resolve()
      })
    }
    void run().then(() => controller.abort(new Error('workspace follow ended')), error => {
      if (!signal.aborted) {
        this.failures++
        controller.abort(error)
      }
    })
  }

  private async watch(signal: AbortSignal, baseline: () => void): Promise<void> {
    let initialized = false
    for await (const frame of this.workspace.follow(signal) as AsyncIterable<WorkspaceFrame>) {
      if (signal.aborted) return
      if (!initialized && frame.type !== 'baseline') throw new Error('workspace follow missing baseline')
      if (frame.type === 'baseline' || frame.type === 'replace') {
        this.raw = [...frame.value.items]
        this.environments = new Map((frame.value.environments ?? []).map(env => [env.environmentId, directories(env)]))
        this.pinned = frame.value.pinnedSessionIds && [...frame.value.pinnedSessionIds]
        this.archivedSessionIds = [...frame.value.archivedSessionIds]
        this.archivedChangedAt = Math.max(Date.now(), this.archivedChangedAt + 1)
      } else if (frame.type === 'upsert') {
        const index = this.raw.findIndex(item => item.workspaceId === frame.workspace.workspaceId)
        if (index === -1) this.raw.push(frame.workspace)
        else this.raw[index] = frame.workspace
      } else if (frame.type === 'remove') {
        this.raw = this.raw.filter(item => item.workspaceId !== frame.workspaceId)
      } else if (frame.type === 'order') {
        const byId = new Map<string, WorkspaceRow>(this.raw.map(item => [item.workspaceId, item]))
        this.raw = frame.workspaceIds.map(id => byId.get(id)).filter((item): item is WorkspaceRow => !!item)
      } else if (frame.type === 'archived') {
        this.archivedSessionIds = [...frame.archivedSessionIds]
        this.archivedChangedAt = Math.max(Date.now(), this.archivedChangedAt + 1)
      } else if (frame.type === 'pinned') {
        this.pinned = [...frame.pinnedSessionIds]
      } else if (frame.type === 'environment') {
        this.environments.set(frame.environment.environmentId, directories(frame.environment))
      } else if (frame.type === 'environmentRemoved') {
        this.environments.set(frame.environmentId, [])
      } else continue
      if (frame.type !== 'pinned' && frame.type !== 'archived') {
        this.items = this.raw.map(item => toOldWorkspaceView(item, this.environments.get(item.defaultEnvironmentId ?? '')))
      }
      const notify = this.revision > 0
      this.revision++
      if (!initialized) { initialized = true; baseline() }
      if (notify) this.notify?.(this.revision)
    }
  }

  async setPinned(sessionId: string, pinned: boolean): Promise<{ pinnedSessionIds: string[] }> {
    const action = Reflect.get(this.workspace as object, pinned ? 'pinSession' : 'unpinSession')
    if (!sessionId || typeof action !== 'function') throw new Error('宿主不支持同步置顶')
    const before = this.revision
    const result = await action.call(this.workspace, { sessionId }) as { pinnedSessionIds?: unknown }
    const ids = result?.pinnedSessionIds
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string') || ids.includes(sessionId) !== pinned) {
      throw new Error('未确认 DSH 置顶变更')
    }
    // An acknowledgement can precede its follow frame, but never overrule a later frame.
    if (!this.disposed && this.revision === before) {
      this.pinned = [...ids]
      this.revision++
      this.notify?.(this.revision)
    }
    return { pinnedSessionIds: [...ids] }
  }

  /** 停止 follow 流（插件 dispose）。 */
  dispose(): void {
    this.disposed = true
    this.feed?.controller.abort()
  }
}

/** Missing environment data is normal on older hosts. A removed environment no longer owns any path. */
function toOldWorkspaceView(view: WorkspaceRow, paths?: string[]): OldWorkspaceView {
  return {
    workspaceId: view.workspaceId as string,
    path: paths === undefined ? view.path : paths[0] ?? '',
    ...(view.defaultEnvironmentId ? { defaultEnvironmentId: view.defaultEnvironmentId } : {}),
    ...(paths?.length ? { resourcePaths: paths } : {}),
    title: view.title,
    sessionIds: [...view.sessionIds],
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  }
}
