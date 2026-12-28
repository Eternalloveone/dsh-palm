/* PWA worker for the standalone /m mobile shell. */
// Build hash is injected by the host when it serves this file
// (`mobile-routes.ts` substitutes __BUILD_HASH__ with the current bundle hash).
// A new build therefore ships different worker bytes, which is what makes the
// browser install a new worker and run the activate cleanup below. A hardcoded
// name (the old `-v6`) meant bundle-only releases never touched the cache and
// old bundles piled up forever, eating the IndexedDB/outbox quota.
const BUILD_HASH = '__BUILD_HASH__'
const CACHE_NAME = `dsh-remote-mobile-shell-${BUILD_HASH}`
const OFFLINE_URL = '/m/offline.html'
/**
 * The shell document, cached under a query-less key. A navigation carries
 * `?workspace=…&session=…`, so the request URL can never be the cache key; any
 * offline navigation is answered with this one shell (the SPA reads the query
 * from `location` after boot).
 */
const SHELL_URL = '/m/'
const SHELL_PATHS = new Set([
  '/m/',
  '/m/boot-skin.js',
  '/m/running-whale.png',
  '/m/manifest.webmanifest',
  '/m/apple-touch-icon.png',
  '/m/icon-192.png',
  '/m/icon-512.png',
  OFFLINE_URL,
])

// First-visit imports can finish before this worker controls the page. Follow
// only the emitted bundle's relative JS imports (including lazy import() calls).
// Never accept arbitrary URLs, query strings, parent paths or API endpoints.
async function precacheModules(cache, url, seen = new Set()) {
  if (seen.has(url)) return
  seen.add(url)
  await cache.add(url)
  const source = await (await cache.match(url)).text()
  const imports = source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)["'\x60]\.\/(mobile\/)?([A-Za-z0-9_-]+\.js)["'\x60]/g)
  const entry = url.startsWith('/m/mobile.js?')
  const jobs = []
  for (const [, folder, file] of imports) {
    if (entry === Boolean(folder)) jobs.push(precacheModules(cache, '/m/mobile/' + file, seen))
  }
  await Promise.all(jobs)
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    const page = await fetch(SHELL_URL, { cache: 'no-store' })
    if (!page.ok || page.redirected) throw new Error('mobile shell unavailable')
    const html = await page.clone().text()
    const script = /src="(\/m\/mobile\.js\?v=[0-9a-f]{8})"/.exec(html)
    if (!script) throw new Error('mobile shell has no versioned script')
    const css = /<link rel="stylesheet" href="(\/m\/assets\/app\.css\?v=[0-9a-f]{8})"/.exec(html)
    // Keep the previous worker active if an update is incomplete. Only replace
    // the shell once its code and styles are available in CacheStorage.
    await Promise.all([
      precacheModules(cache, script[1]),
      css && cache.add(css[1]),
      Promise.allSettled([cache.add(OFFLINE_URL), cache.add('/m/boot-skin.js'), cache.add('/m/running-whale.png')]),
    ])
    await cache.put(SHELL_URL, page)
    // Take over on the next page load instead of waiting for every client to
    // close: an iOS home-screen PWA is frozen, not destroyed, so "waiting" can
    // last for days and the user keeps the old build.
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    for (const key of keys) {
      // Every build gets its own cache (name carries the build hash); anything
      // else is from an older build and is dead weight.
      if (key.startsWith('dsh-remote-mobile-shell-') && key !== CACHE_NAME) {
        await caches.delete(key)
      }
    }
    // NOTE: the current cache must NOT be pruned here. It used to delete every
    // `/m/mobile.js?v=…` entry and every `/m/mobile/` chunk, which is exactly
    // what install had just precached — making the precache 100% wasted work.
    await self.clients.claim()
  })())
})

/* Web Push (L2): show the notification the host pushed. The payload is the
   same shape the L1 channel delivers ({ title, body, tag, data }). */
self.addEventListener('push', event => {
  let title = 'DSH Remote'
  let body = ''
  let tag = ''
  let data = {}
  let actions = []
  try {
    const parsed = event.data ? event.data.json() : {}
    if (typeof parsed.title === 'string' && parsed.title !== '') title = parsed.title
    if (typeof parsed.body === 'string') body = parsed.body
    if (typeof parsed.tag === 'string') tag = parsed.tag
    if (parsed.data !== null && typeof parsed.data === 'object') data = parsed.data
    // Lock-screen buttons. Chrome/Android render these on the notification;
    // iOS ignores the field entirely (its Web Push has no action support), so
    // the same payload still lands there as a plain tap-through.
    if (Array.isArray(parsed.actions)) {
      actions = parsed.actions
        .filter(action => action !== null && typeof action === 'object' && typeof action.action === 'string')
        .map(action => ({ action: action.action, title: String(action.title ?? action.action) }))
    }
  } catch {
    // Non-JSON payload: fall back to the defaults.
  }
  event.waitUntil(self.registration.showNotification(title, {
    body,
    tag,
    icon: '/m/icon-192.png',
    data,
    ...(actions.length > 0 ? { actions } : {}),
  }))
})

/* Answer an approval straight from the notification — no app, no window.
   Returns a short verdict string for the toast. */
async function answerFromNotification(record, action) {
  const rpcId = typeof record.decisionRpcId === 'string' ? record.decisionRpcId : ''
  const approvalId = typeof record.decisionId === 'string' ? record.decisionId : ''
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
  if (rpcId === '' || approvalId === '' || sessionId === '') return '这个审批已经过期'
  const outcome = action === 'allow' ? 'allowed-once' : 'rejected'
  try {
    const response = await fetch('/m/api/mobile.respond', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        rpcId: `sw-${Date.now().toString(36)}`,
        payload: { rpcId, response: { sessionId, approvalId, outcome } },
      }),
    })
    const body = await response.json()
    const result = body && body.result ? body.result : {}
    if (result.ok === true) return outcome === 'allowed-once' ? '已允许' : '已拒绝'
    const message = result.error && typeof result.error.message === 'string' ? result.error.message : '答复失败'
    return message
  } catch {
    return '网络不可用，请打开 app 处理'
  }
}

/* Notification click: focus an existing window or open one, deep-linked to
   the session the notification came from. When the tap was one of the
   lock-screen buttons, answer instead and stay out of the way. */
self.addEventListener('notificationclick', event => {
  event.notification.close()
  const target = event.notification.data
  const url = new URL('/m/', self.location.origin)
  if (target !== null && typeof target === 'object') {
    const record = target
    if (typeof record.workspaceId === 'string' && record.workspaceId !== '') {
      url.searchParams.set('workspace', record.workspaceId)
    }
    if (typeof record.sessionId === 'string' && record.sessionId !== '') {
      url.searchParams.set('session', record.sessionId)
    }
    // Tapping the body of a decision notification lands ON the decision, not
    // on the session: iOS has no action buttons, so this is how a blocked
    // turn gets answered there without hunting for the panel.
    if (typeof record.decisionId === 'string' && record.decisionId !== '') {
      url.searchParams.set('decision', record.decisionId)
      if (typeof record.decisionKind === 'string' && record.decisionKind !== '') {
        url.searchParams.set('decisionKind', record.decisionKind)
      }
    }
    const action = typeof event.action === 'string' ? event.action : ''
    if ((action === 'allow' || action === 'deny') && record.decisionKind === 'approval') {
      event.waitUntil(answerFromNotification(record, action).then(verdict => self.registration.showNotification(verdict, {
        tag: 'dsh-verdict',
        icon: '/m/icon-192.png',
        silent: true,
      })).catch(() => {}))
      return
    }
  }
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windowClients => {
    for (const client of windowClients) {
      if ('focus' in client) {
        client.focus()
        // 已经在这个目标上（同 path+query）就只聚焦，不 navigate：
        // 旧实现无条件 navigate → 点通知会把正在看的会话整页重载（滚动位置、
        // 输入框草稿、展开状态全丢）。换成"只在目标不同时才跳"。
        const sameTarget = (() => {
          try {
            const current = new URL(client.url)
            return current.pathname + current.search === url.pathname + url.search
          } catch {
            return false
          }
        })()
        if (!sameTarget && 'navigate' in client) client.navigate(url.toString())
        return
      }
    }
    return clients.openWindow(url.toString())
  }))
})

/* Subscription rotation (pushsubscriptionchange): the endpoint can be replaced
   without the page knowing. There is no payload here, so ask every open window
   to re-subscribe via the normal app path and re-register it host-side; when no
   window is open the next app start's enableWebPush covers it. */
self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) client.postMessage({ type: 'palm:resubscribe' })
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/m/api' || url.pathname.startsWith('/m/api/')) return

  // Versioned bundle: cache-first, keyed by the full URL (the content hash in
  // the query). A repeat open of the same version costs no network at all;
  // an upgrade changes the page's hash (the navigation below is network-first),
  // so the new URL misses the cache and fetches fresh bytes automatically.
  // The unversioned URL carries no such guarantee and stays network-first.
  if (url.pathname === '/m/mobile.js') {
    event.respondWith(url.search === '' ? networkFirst(request, request) : cacheFirst(request))
    return
  }

  // 独立样式表：URL 带内容 hash 时等同于不可变资源，cache-first 永远正确。
  if (url.pathname === '/m/assets/app.css') {
    event.respondWith(url.search === '' ? networkFirst(request, request) : cacheFirst(request))
    return
  }

  /* Local patch (2026-10-21): the surface is split into content-hashed chunks
     under /m/mobile/ (the chat and settings views). Their URL contains the
     build hash, so cache-first is always correct — and it is what keeps a
     lazy view from paying a download on every open. Cache entries are purged
     on activate by the bundle rule below, which drops the whole /m/ prefix. */
  if (url.pathname.startsWith('/m/mobile/')) {
    event.respondWith(cacheFirst(request))
    return
  }

  // Only artwork that this device actually requests. The server checks the skin manifest.
  if (!url.search && /^\/m\/skin-assets\/[\w.-]+\/[\w.-]+\.(?:png|jpe?g|svg|webp)$/i.test(url.pathname)) {
    event.respondWith(networkFirst(request, request))
    return
  }

  const isMobileNavigation = request.mode === 'navigate' && (url.pathname === '/m/' || url.pathname === '/m')
  if (isMobileNavigation) {
    event.respondWith(navigationFirst(request))
    return
  }

  if (SHELL_PATHS.has(url.pathname)) event.respondWith(networkFirst(request, url.pathname))
})

/**
 * Serve the cached bytes for an immutable, content-hashed URL, fetching and
 * caching them on a miss. The hash in the URL is the version, so a hit can
 * never be stale.
 */
async function cacheFirst(request) {
  const cached = await readCache(request)
  if (cached !== undefined) return cached
  try {
    const response = await fetch(request)
    if (response.ok) await saveResponse(request, response)
    return response
  } catch {
    return new Response('', { status: 503, statusText: 'Service Unavailable' })
  }
}

/**
 * Navigation: network-first, cache the shell on success, fall back to the
 * cached shell when offline (a frozen phone can still boot the app and read
 * cached conversations), then to the static offline page.
 */
async function navigationFirst(request) {
  try {
    const response = await fetch(request)
    if (response.status >= 500) throw new Error('mobile shell unavailable')
    if (response.ok && !response.redirected) {
      try {
        const cache = await caches.open(CACHE_NAME)
        await cache.put(SHELL_URL, response.clone())
      } catch { /* A storage error must not discard a successful navigation. */ }
    }
    return response
  } catch {
    return await readCache(SHELL_URL) ?? await readCache(OFFLINE_URL) ?? unavailable()
  }
}

async function readCache(request) {
  try {
    const cache = await caches.open(CACHE_NAME)
    return await cache.match(request)
  } catch {
    return undefined
  }
}

async function saveResponse(request, response) {
  try {
    const cache = await caches.open(CACHE_NAME)
    await cache.put(request, response.clone())
  } catch { /* Private browsing and quota limits can disable cache writes. */ }
}

function unavailable() {
  return new Response('', { status: 503, statusText: 'Service Unavailable' })
}

async function networkFirst(request, fallbackPath) {
  try {
    const response = await fetch(request)
    if (response.status >= 500) throw new Error('mobile shell unavailable')
    if (response.ok && !response.redirected && new URL(request.url).search === '') await saveResponse(request, response)
    return response
  } catch {
    return await readCache(request) ?? (fallbackPath === request ? undefined : await readCache(fallbackPath)) ?? unavailable()
  }
}
