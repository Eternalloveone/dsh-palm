/** PWA registration for the standalone /m mobile surface. */
export const MOBILE_PWA_SCOPE = '/m/'
export const MOBILE_SERVICE_WORKER_URL = '/m/service-worker.js'

/** Images on the very first paint can finish before the worker claims the page. */
function warmVisibleArt(): void {
  const paths = new Set<string>()
  for (const entry of performance.getEntriesByType('resource')) {
    if (!entry.name.startsWith(location.origin + '/m/skin-assets/')) continue
    const url = new URL(entry.name)
    if (!url.search && /^\/m\/skin-assets\/[\w.-]+\/[\w.-]+\.(?:png|jpe?g|svg|webp)$/i.test(url.pathname)) paths.add(url.pathname)
  }
  for (const path of paths) void fetch(path, { cache: 'force-cache' }).catch(() => undefined)
}

/** Register the mobile shell worker when the current browser supports it. */
export async function registerMobilePwa(
  serviceWorker: Pick<ServiceWorkerContainer, 'register'> & Partial<Pick<ServiceWorkerContainer, 'controller' | 'addEventListener'>> | undefined = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker,
): Promise<void> {
  if (serviceWorker === undefined) return

  try {
    if (serviceWorker.controller === null && typeof window !== 'undefined') {
      serviceWorker.addEventListener?.('controllerchange', () => {
        if (document.readyState === 'complete') warmVisibleArt()
        else window.addEventListener('load', warmVisibleArt, { once: true })
      }, { once: true })
    }
    await serviceWorker.register(MOBILE_SERVICE_WORKER_URL, {
      scope: MOBILE_PWA_SCOPE,
      updateViaCache: 'none',
    })
  } catch {
    // HTTP LAN origins cannot register workers; the online mobile UI still works.
  }
}
