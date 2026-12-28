/**
 * `workspace.list` → `workspace.follow` 适配器：归档集要带**版本号**。
 *
 * 为什么需要版本号：这份归档集是活的（follow 增量维护），而手机端的花名册快照只在
 * 下一次全量枚举时才抄一份 —— 没有版本号，读列表的人分不清"活值比快照新"还是
 * "follow 流还没起来（空集不可信）"，只能继续等那一分钟，或者更糟：把空集当真，
 * 于是所有归档会话一起回到列表。
 */
import { describe, expect, it } from 'vitest'
import type { WorkspaceController } from '@deepseek-ai/dsh-api-workspace-controller'
import { WorkspaceListAdapter } from './api-proxy-workspace.ts'

/** 可由测试逐帧推进的假 follow 流。 */
function fakeController(): { controller: WorkspaceController; push: (frame: unknown) => void } {
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  async function* frames(): AsyncGenerator<unknown> {
    for (;;) {
      if (queue.length === 0) await new Promise<void>(resolve => { wake = resolve })
      while (queue.length > 0) yield queue.shift()
    }
  }
  const controller = {
    follow: () => frames(),
  } as unknown as WorkspaceController
  return {
    controller,
    push: (frame) => { queue.push(frame); wake?.(); wake = undefined },
  }
}

/** 让 follow 的 for-await 走完一轮。 */
const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })

describe('WorkspaceListAdapter lifecycle', () => {
  it('joins directory resources by environment id and tracks pins, replacement and removal without leaking old paths', async () => {
    const { controller, push } = fakeController()
    const revisions: number[] = []
    const adapter = new WorkspaceListAdapter(controller, revision => { revisions.push(revision) })
    const ws = { workspaceId: 'a', defaultEnvironmentId: 'e', title: 'a', path: '/a', sessionIds: ['s'] }
    const env = (...paths: string[]) => ({
      environmentId: 'e', resources: paths.map(path => ({ kind: 'dir', path })),
    })
    try {
      const pending = adapter.list()
      push({ type: 'baseline', value: { items: [ws], environments: [env('/a', '/b')], pinnedSessionIds: ['s'], archivedSessionIds: [] } })
      const first = await pending
      expect(first).toMatchObject({ items: [{ path: '/a', resourcePaths: ['/a', '/b'] }], pinnedSessionIds: ['s'] })
      push({ type: 'environment', environment: env('/c', '/d') })
      push({ type: 'pinned', pinnedSessionIds: [] })
      await settle()
      expect(await adapter.list()).toMatchObject({ items: [{ path: '/c', resourcePaths: ['/c', '/d'] }], pinnedSessionIds: [] })
      expect(first.items[0]?.path).toBe('/a')
      push({ type: 'environmentRemoved', environmentId: 'e' })
      await settle()
      expect((await adapter.list()).items[0]?.resourcePaths).toBeUndefined()
      push({ type: 'replace', value: { items: [ws], environments: [env('/f')], archivedSessionIds: ['s'], pinnedSessionIds: ['n'] } })
      await settle()
      expect(await adapter.list()).toMatchObject({ items: [{ path: '/f', resourcePaths: ['/f'] }], archivedSessionIds: ['s'], pinnedSessionIds: ['n'] })
      expect(revisions.length).toBe(4)
      expect(new Set(revisions).size).toBe(4)
    } finally { adapter.dispose() }
  })

  it('aborting one read does not close another caller’s follow or publish an empty snapshot', async () => {
    const { controller, push } = fakeController()
    const adapter = new WorkspaceListAdapter(controller)
    const signal = new AbortController()
    try {
      const pending = adapter.list()
      const cancelled = adapter.list(signal.signal)
      signal.abort()
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      push({ type: 'baseline', value: { items: [], archivedSessionIds: ['ok'] } })
      expect((await pending).archivedSessionIds).toEqual(['ok'])
    } finally { adapter.dispose() }
  })

  it('A8 waits for a real baseline across concurrent first reads', async () => {
    const { controller, push } = fakeController()
    const adapter = new WorkspaceListAdapter(controller)
    try {
      const pending = Promise.all([adapter.list(), adapter.list()])
      await settle()
      push({ type: 'baseline', value: { items: [{ workspaceId: 'w', sessionIds: ['s'] }], archivedSessionIds: [] } })
      expect((await pending).map(result => result.items[0]?.workspaceId)).toEqual(['w', 'w'])
    } finally { adapter.dispose() }
  })

  it.each(['end', 'error'])('A9 reconnects with a fresh baseline after stream %s', async reason => {
    let calls = 0
    const adapter = new WorkspaceListAdapter({
      async *follow() {
        calls++
        yield { type: 'baseline', value: { items: [], archivedSessionIds: ['s-' + calls] } }
        if (reason === 'error') throw Error('disconnect')
      },
    } as unknown as WorkspaceController)
    try {
      await adapter.list()
      await settle()
      const next = await adapter.list()
      expect(calls).toBe(2)
      expect(next.archivedSessionIds).toEqual(['s-2'])
    } finally { adapter.dispose() }
  })
})

describe('WorkspaceListAdapter：归档集变化时刻', () => {
  it('baseline 之前是 0（不可信），baseline 与每帧 archived 增量都会刷新它', async () => {
    const { controller, push } = fakeController()
    const adapter = new WorkspaceListAdapter(controller)
    try {
      const pending = adapter.list()
      const before = adapter.peek()
      expect(before.archivedChangedAt).toBe(0)
      expect(before.archivedSessionIds).toEqual([])

      push({ type: 'baseline', value: { items: [], archivedSessionIds: ['session-a'] } })
      await settle()
      const afterBaseline = await pending
      expect(afterBaseline.archivedChangedAt).toBeGreaterThan(0)
      expect(afterBaseline.archivedSessionIds).toEqual(['session-a'])

      const baselineAt = afterBaseline.archivedChangedAt
      push({ type: 'archived', archivedSessionIds: ['session-a', 'session-b'] })
      await settle()
      const afterArchive = await adapter.list()
      // 桌面/另一台手机删了会话：时刻必须往前走，读列表的人才知道"活值比快照新"。
      expect(afterArchive.archivedChangedAt).toBeGreaterThan(baselineAt)
      expect(afterArchive.archivedSessionIds).toEqual(['session-a', 'session-b'])
    } finally {
      adapter.dispose()
    }
  })
})
