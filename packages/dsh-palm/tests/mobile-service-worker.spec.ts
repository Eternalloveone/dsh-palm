import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const ORIGIN = 'https://dsh.example'
/** Any legacy name: activate must delete it while keeping the current cache. */
const CACHE_NAME = 'dsh-remote-mobile-shell-v3'
/** The name the served source carries once the host substitutes the hash. */
const SERVED_CACHE_NAME = 'dsh-remote-mobile-shell-__BUILD_HASH__'

type WorkerRequest = { method: string; mode: string; url: string }
type FetchListener = (event: { request: WorkerRequest; respondWith(response: Promise<Response> | Response): void }) => void
type LifecycleListener = (event: { waitUntil(promise: Promise<unknown>): void }) => void

interface WorkerHarness {
  dispatch(request: WorkerRequest): Promise<Response | undefined>
  setCached(path: string, response: Response): void
  cached(path: string): Response | undefined
  dispatchLifecycle(type: 'install' | 'activate'): Promise<void>
  dispatchNotificationClick(record: Record<string, unknown> | null, action?: string): Promise<void>
  dispatchPushSubscriptionChange(): Promise<void>
  posted: unknown[]
  clientCalls: { focus: number; navigate: string[] }
  lifecycle: { skipped: number; claimed: number }
  deleted: string[]
}

/** Fake window clients used by notificationclick / pushsubscriptionchange. */
interface FakeClient {
  url: string
  focus(): void
  navigate(url: string): void
  postMessage(message: unknown): void
}

function cacheKey(input: unknown): string {
  const url = typeof input === 'string' ? input : (input as { url: string }).url
  return new URL(url, ORIGIN).href
}

async function loadWorker(
  fetcher: (request: WorkerRequest) => Promise<Response>,
  cacheNames: string[] = [CACHE_NAME],
  windowClientUrls: string[] = [],
  failure?: 'open' | 'match' | 'put',
): Promise<WorkerHarness> {
  const handlers = new Map<string, (event: never) => void>()
  const entries = new Map<string, Response>()
  const deleted: string[] = []
  const lifecycle = { skipped: 0, claimed: 0 }
  const posted: unknown[] = []
  const clientCalls = { focus: 0, navigate: [] as string[] }
  const windowClients: FakeClient[] = windowClientUrls.map(url => ({
    url,
    focus: () => { clientCalls.focus += 1 },
    navigate: (target: string) => { clientCalls.navigate.push(target) },
    postMessage: (message: unknown) => { posted.push(message) },
  }))
  const cache = {
    add: async (input: unknown): Promise<void> => {
      const key = cacheKey(input)
      entries.set(key, (await fetcher({ method: 'GET', mode: 'same-origin', url: key })).clone())
    },
    match: async (input: unknown): Promise<Response | undefined> => {
      if (failure === 'match') throw new Error('CacheStorage cannot read')
      return entries.get(cacheKey(input))?.clone()
    },
    put: async (input: unknown, response: Response): Promise<void> => {
      if (failure === 'put') throw new Error('quota exceeded')
      entries.set(cacheKey(input), response.clone())
    },
    keys: async () => [...entries.keys()].map(key => ({ url: key })),
    delete: async (input: unknown): Promise<boolean> => entries.delete(cacheKey(input)),
  }
  const caches = {
    open: async (_name: string) => {
      if (failure === 'open') throw new Error('CacheStorage disabled')
      return cache
    },
    keys: async () => [...cacheNames],
    delete: async (name: string): Promise<boolean> => { deleted.push(name); return true },
  }
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: never) => void): void => { handlers.set(type, listener) },
    skipWaiting: async (): Promise<void> => { lifecycle.skipped += 1 },
    clients: {
      claim: async (): Promise<void> => { lifecycle.claimed += 1 },
      matchAll: async (): Promise<FakeClient[]> => windowClients,
    },
  }
  const source = await readFile(new URL('../assets/mobile-service-worker.js', import.meta.url), 'utf8')
  // Browsers expose `clients` both as a global and as self.clients; the worker
  // uses the global in notificationclick, so the sandbox must provide it.
  runInNewContext(source, { Error, Promise, Response, Set, URL, caches, fetch: fetcher, self, clients: self.clients })
  const fetchListener = handlers.get('fetch') as FetchListener | undefined
  if (fetchListener === undefined) throw new Error('worker did not register a fetch listener')

  return {
    lifecycle,
    deleted,
    setCached: (path, response) => { entries.set(new URL(path, ORIGIN).href, response.clone()) },
    cached: (path) => entries.get(new URL(path, ORIGIN).href),
    dispatch: async (request) => {
      let response: Promise<Response> | undefined
      fetchListener({
        request,
        respondWith: (value) => { response = Promise.resolve(value) },
      })
      return response === undefined ? undefined : await response
    },
    dispatchLifecycle: async (type) => {
      const listener = handlers.get(type) as LifecycleListener | undefined
      if (listener === undefined) throw new Error(`worker did not register ${type}`)
      const waits: Array<Promise<unknown>> = []
      listener({ waitUntil: (promise) => { waits.push(promise) } })
      await Promise.all(waits)
    },
    dispatchNotificationClick: async (record, action = '') => {
      const listener = handlers.get('notificationclick') as ((event: unknown) => void) | undefined
      if (listener === undefined) throw new Error('worker did not register notificationclick')
      const waits: Array<Promise<unknown>> = []
      listener({
        notification: { data: record, close: () => {} },
        action,
        waitUntil: (promise: Promise<unknown>) => { waits.push(promise) },
      })
      await Promise.all(waits)
    },
    dispatchPushSubscriptionChange: async () => {
      const listener = handlers.get('pushsubscriptionchange') as ((event: unknown) => void) | undefined
      if (listener === undefined) throw new Error('worker did not register pushsubscriptionchange')
      const waits: Array<Promise<unknown>> = []
      listener({ waitUntil: (promise: Promise<unknown>) => { waits.push(promise) } })
      await Promise.all(waits)
    },
    posted,
    clientCalls,
  }
}

describe('mobile service worker', () => {
  it.each(['open', 'match', 'put'] as const)('does not turn a healthy host into a blank page if cache.%s fails', async failure => {
    const worker = await loadWorker(async () => new Response('fresh'), [], [], failure)
    for (const path of ['/m/?session=s', '/m/mobile.js?v=1122aabb', '/m/mobile/shared-X.js', '/m/assets/app.css', '/m/boot-skin.js']) {
      const response = await worker.dispatch({ method: 'GET', mode: path.includes('?session') ? 'navigate' : 'same-origin', url: ORIGIN + path })
      expect(response?.status, path).toBe(200)
      expect(await response?.text(), path).toBe('fresh')
    }
  })

  it('returns a controlled unavailable response if neither network nor cache works', async () => {
    const worker = await loadWorker(async () => { throw new Error('offline') }, [], [], 'open')
    for (const path of ['/m/', '/m/mobile/shared-X.js', '/m/mobile.js']) {
      expect((await worker.dispatch({ method: 'GET', mode: 'navigate', url: ORIGIN + path }))?.status).toBe(503)
    }
  })

  it('never replaces a working shell with a server error during installation', async () => {
    const worker = await loadWorker(async () => new Response('busy', { status: 503 }))
    worker.setCached('/m/', new Response('good'))
    await expect(worker.dispatchLifecycle('install')).rejects.toThrow('shell')
    expect(worker.lifecycle.skipped).toBe(0)
    expect(await worker.cached('/m/')?.text()).toBe('good')
  })

  it('precaches only this build’s local modules, including dynamic imports, on first visit', async () => {
    const worker = await loadWorker(async request => {
      const url = cacheKey(request)
      if (url === ORIGIN + '/m/') return new Response('<script src="/m/mobile.js?v=abcdef12"></script>')
      if (url.endsWith('mobile.js?v=abcdef12')) return new Response([
        'import {h}from"./mobile/vendor-HASH.js";import "./mobile/shared-A_2.js";',
        'await import(`./mobile/ChatView-b4ID.js`);import("./mobile/../api/token.js");',
        'import("https://external.invalid/remote.js");import("./mobile/no.js?not-local");',
      ].join(''))
      return new Response('module')
    })
    await worker.dispatchLifecycle('install')
    for (const path of ['/m/boot-skin.js', '/m/running-whale.png', '/m/mobile/vendor-HASH.js', '/m/mobile/shared-A_2.js', '/m/mobile/ChatView-b4ID.js']) {
      expect(await worker.cached(path)?.text(), path).toBe('module')
    }
    for (const path of ['/m/api/token.js', '/m/mobile/no.js?not-local', 'https://external.invalid/remote.js']) {
      expect(worker.cached(path)).toBeUndefined()
    }
  })

  it('caches requested bundled skin art without caching arbitrary files or query strings', async () => {
    let online = true
    const worker = await loadWorker(async () => {
      if (!online) throw new Error('offline')
      return new Response('art', { headers: { 'content-type': 'image/jpeg' } })
    })
    const read = (path: string) => worker.dispatch({ method: 'GET', mode: 'same-origin', url: ORIGIN + path })
    const path = '/m/skin-assets/maid-atelier/maid-stand.jpg'
    expect(await (await read(path))?.text()).toBe('art')
    online = false
    expect(await (await read(path))?.text()).toBe('art')
    for (const other of [path + '?query=1', path + '.html', '/m/skin-assets/other.js', '/m/api/example.jpg']) {
      expect(await read(other)).toBeUndefined()
      expect(worker.cached(other)).toBeUndefined()
    }
  })

  it('boots the cached shell when a navigation cannot reach the host (real offline)', async () => {
    // 审计 P1：导航只回 offline.html → 断网时缓存的会话完全打不开。
    // 现在：网络失败 → 缓存 shell（SPA 自己会显离线条 + 本地缓存）。
    const fetcher = vi.fn().mockResolvedValue(new Response('upstream unavailable', { status: 503 }))
    const worker = await loadWorker(fetcher)
    worker.setCached('/m/', new Response('stale mobile shell'))
    worker.setCached('/m/offline.html', new Response('offline page'))

    const response = await worker.dispatch({ method: 'GET', mode: 'navigate', url: ORIGIN + '/m/' })
    expect(response).toBeDefined()
    expect(await response?.text()).toBe('stale mobile shell')
  })

  it('falls back to the static offline page only when no shell was cached', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('nope', { status: 503 }))
    const worker = await loadWorker(fetcher)
    worker.setCached('/m/offline.html', new Response('offline page'))

    const response = await worker.dispatch({ method: 'GET', mode: 'navigate', url: ORIGIN + '/m/' })
    expect(await response?.text()).toBe('offline page')
  })

  it('caches the shell from a successful navigation (deep links included)', async () => {
    const fetcher = vi.fn(async () => new Response('<html>fresh shell</html>', { status: 200 }))
    const worker = await loadWorker(fetcher)

    const response = await worker.dispatch({
      method: 'GET',
      mode: 'navigate',
      url: ORIGIN + '/m/?workspace=w1&session=s1',
    })
    expect(await response?.text()).toContain('fresh shell')
    // 深链的 query 不能成为缓存键；shell 恒以 /m/ 存。
    expect(await worker.cached('/m/')?.text()).toContain('fresh shell')
  })

  it('caches the versioned mobile bundle under its full URL and falls back to the same version offline', async () => {
    const bundleUrl = ORIGIN + '/m/mobile.js?v=abc12345'
    const fetcher = vi.fn().mockResolvedValue(new Response('fresh bundle'))
    const worker = await loadWorker(fetcher)

    // Network hit: served and cached under the full (hash-carrying) URL.
    const online = await worker.dispatch({ method: 'GET', mode: 'same-origin', url: bundleUrl })
    expect(await online?.text()).toBe('fresh bundle')
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Offline: the same-version cached copy is served; a different hash never is.
    const offlineFetcher = vi.fn().mockRejectedValue(new TypeError('offline'))
    const offlineWorker = await loadWorker(offlineFetcher)
    offlineWorker.setCached('/m/mobile.js?v=abc12345', new Response('cached same version'))
    const fallback = await offlineWorker.dispatch({ method: 'GET', mode: 'same-origin', url: bundleUrl })
    expect(await fallback?.text()).toBe('cached same version')

    const otherVersion = await offlineWorker.dispatch({ method: 'GET', mode: 'same-origin', url: ORIGIN + '/m/mobile.js?v=deadbeef' })
    expect(otherVersion).toBeDefined()
    expect(otherVersion?.status).toBe(503)
  })

  it('does not intercept the paired-device mobile API channel', async () => {
    const fetcher = vi.fn()
    const worker = await loadWorker(fetcher)

    const response = await worker.dispatch({ method: 'GET', mode: 'same-origin', url: ORIGIN + '/m/api/mobile.preferences' })
    expect(response).toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('precaches the current bundle on install and keeps it through activate', async () => {
    const fetcher = vi.fn(async (input: unknown) => {
      const url = typeof input === 'string' ? new URL(input, ORIGIN).href : (input as { url: string }).url
      if (url.endsWith('/m/')) return new Response('<script src="/m/mobile.js?v=abcdef12"></script>')
      return new Response('bundle bytes')
    })
    const worker = await loadWorker(fetcher)

    await worker.dispatchLifecycle('install')
    expect(fetcher).toHaveBeenCalled()
    expect(worker.cached('/m/mobile.js?v=abcdef12')).toBeDefined()

    // The old activate deleted every `?v=` bundle entry and every chunk — i.e.
    // exactly what install had just precached, so the precache was pure waste.
    await worker.dispatchLifecycle('activate')
    expect(worker.cached('/m/mobile.js?v=abcdef12')).toBeDefined()
    expect(worker.lifecycle.skipped).toBe(1)
    expect(worker.lifecycle.claimed).toBe(1)
  })

  it('activate drops caches from older builds only', async () => {
    const worker = await loadWorker(vi.fn(), [SERVED_CACHE_NAME, CACHE_NAME])
    await worker.dispatchLifecycle('activate')
    expect(worker.deleted).toEqual([CACHE_NAME])
  })

  it('tapping a notification for the session already open only focuses (no reload)', async () => {
    // 审计 P1：点通知无条件 navigate → 正在看的会话整页重载，草稿/滚动全丢。
    const current = ORIGIN + '/m/?workspace=w1&session=s1'
    const worker = await loadWorker(vi.fn(), [CACHE_NAME], [current])
    await worker.dispatchNotificationClick({ workspaceId: 'w1', sessionId: 's1' })

    expect(worker.clientCalls.focus).toBe(1)
    expect(worker.clientCalls.navigate).toEqual([])
  })

  it('tapping a notification for another session navigates there', async () => {
    const worker = await loadWorker(vi.fn(), [CACHE_NAME], [ORIGIN + '/m/?workspace=w1&session=s1'])
    await worker.dispatchNotificationClick({ workspaceId: 'w1', sessionId: 's2' })

    expect(worker.clientCalls.focus).toBe(1)
    expect(worker.clientCalls.navigate).toHaveLength(1)
    expect(worker.clientCalls.navigate[0]).toContain('session=s2')
  })

  it('asks open windows to re-subscribe when the push endpoint rotates', async () => {
    const worker = await loadWorker(vi.fn(), [CACHE_NAME], [ORIGIN + '/m/'])
    await worker.dispatchPushSubscriptionChange()
    expect(worker.posted).toContainEqual({ type: 'palm:resubscribe' })
  })
})
