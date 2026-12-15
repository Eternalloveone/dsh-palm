/**
 * The mobile surface's page routes: /m canonicalizes to /m/, which serves the
 * standalone phone UI. The page and worker live in the /m/ scope so the PWA
 * can cache only its static shell; the paired-device data channel remains at
 * /m/api and is never handled by the worker.
 */

import { readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { brotliCompress, brotliCompressSync, constants as zlibConstants, gzip, gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { stat as statFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { SKIN_ASSET_ROUTE, resolveSkinAsset } from './skin-assets.ts'

const MOBILE_ROOT = '/m/'
const MOBILE_BUNDLE_URL = '/m/mobile.js'
const MOBILE_MANIFEST_URL = '/m/manifest.webmanifest'
const MOBILE_WORKER_URL = '/m/service-worker.js'
const MOBILE_OFFLINE_URL = '/m/offline.html'
/** 构建期产出的独立样式表（scripts/build-css.mjs）。 */
const MOBILE_CSS_URL = '/m/assets/app.css'
/**
 * 首帧皮肤脚本（2026-11-11，默认改成 Claude 之后加）。
 *
 * 为什么需要它：页面 HTML 是**静态**生成的，只能写死默认皮肤；而用户可能选过别的。
 * 若等 bundle 起来再改 `data-skin`，选了深色皮肤（石墨/夜航）的人每次打开都会先白闪一下。
 * CSP 是 `script-src 'self'`（不许内联），所以做成一个同源小脚本，放在样式表之前同步执行。
 *
 * 名单必须与 `platform/skin.ts` 的 `MobileSkin` 一致——`skin.test.ts` 有断言守着。
 */
const MOBILE_SKIN_IDS = ['graphite', 'paper', 'nocturne', 'newsprint', 'endfield', 'claude', 'matrix', 'xp', 'deep-current', 'mint', 'pink-sakura', 'summer-liquid-glass', 'furina', 'minecraft', 'trading', 'cyber-night', 'wallpaper-exclusive', 'dragon-heir', 'whale-song', 'harbor', 'war-thunder', 'maid-atelier', 'whale-mom', 'blue-fantasy', 'gruvbox-dark', 'nord', 'dracula', 'everforest', 'solarized-light', 'rose-pine-dawn']
/** 浅色底的那几套（极性 = light）；其余是 dark。 */
const MOBILE_LIGHT_SKIN_IDS = ['paper', 'newsprint', 'endfield', 'claude', 'xp', 'deep-current', 'mint', 'pink-sakura', 'summer-liquid-glass', 'furina', 'trading', 'wallpaper-exclusive', 'dragon-heir', 'maid-atelier', 'whale-mom', 'solarized-light', 'rose-pine-dawn']
const MOBILE_BOOT_SKIN_URL = '/m/boot-skin.js'
const MOBILE_BOOT_SKIN_KEY = 'dsh.palm.skin'

/** 首帧脚本正文：读存下来的皮肤，先写 `<html data-skin/data-theme>`，再让样式表落地。 */
function bootSkinScript(): string {
  // 状态栏颜色与 `platform/skin.ts` 的 SKIN_CHROME 必须一致（skin.test.ts 有断言）。
  const chrome = {
    claude: '#ffffff',
    paper: '#faf8f4',
    newsprint: '#f5f3ed',
    endfield: '#e8e8e2',
    nocturne: '#080c14',
    graphite: '#101015',
    matrix: '#040805',
    xp: '#ffffff',
    'deep-current': '#f4f8f7',
    mint: '#f4faf7',
    'pink-sakura': '#fff1f6',
    'summer-liquid-glass': '#eaf6fa',
    furina: '#ffffe1',
    minecraft: '#18221b',
    trading: '#ffffff',
    'cyber-night': '#03050b',
    'wallpaper-exclusive': '#eef4f9',
    'dragon-heir': '#f7f0ec',
    'whale-song': '#061024',
    harbor: '#333c63',
    'war-thunder': '#14170f',
    'maid-atelier': '#fdf3f5',
    'whale-mom': '#eef6fb',
    'blue-fantasy': '#0d1b3d',
    'gruvbox-dark': '#282828',
    'nord': '#2e3440',
    'dracula': '#282a36',
    'everforest': '#2d353b',
    'solarized-light': '#fdf6e3',
    'rose-pine-dawn': '#faf4ed',
  }
  return [
    '(function(){try{',
    `var s=localStorage.getItem(${JSON.stringify(MOBILE_BOOT_SKIN_KEY)});`,
    `if(!s||${JSON.stringify(MOBILE_SKIN_IDS)}.indexOf(s)<0)return;`,
    'var d=document.documentElement;',
    'd.setAttribute("data-skin",s);',
    `d.setAttribute("data-theme",${JSON.stringify(MOBILE_LIGHT_SKIN_IDS)}.indexOf(s)>=0?"light":"dark");`,
    `var c=${JSON.stringify(chrome)};`,
    'var m=document.querySelector(\'meta[name="theme-color"]\');',
    'if(m&&c[s])m.setAttribute("content",c[s]);',
    // 壁纸同一条纪律：首帧就把图垫上，否则每开一次先闪一下纯底色（2026-11-13）。
    'var w=localStorage.getItem("dsh.palm.wallpaper");',
    'if(w){var o=JSON.parse(w);if(o&&o.image){d.setAttribute("data-wall","on");',
    'd.style.setProperty("--palm-wall-img",\'url("\'+o.image+\'")\');',
    'd.style.setProperty("--palm-wall-mask",String(o.mask));',
    'd.style.setProperty("--palm-wall-blur",String(o.blur));}}',
    '}catch(e){}})()',
  ].join('')
}

/** The standalone mobile bundle (built artifact, next to this file's own lib output). */
function mobileBundlePath(): string {
  return fileURLToPath(new URL('../lib/mobile.js', import.meta.url))
}

/** 编译后的样式表（构建产物，与 bundle 同目录）。 */
function mobileCssPath(): string {
  return fileURLToPath(new URL('../lib/mobile/app.css', import.meta.url))
}

/** 拆包后的 chunk 目录 URL 前缀（与 tsdown 的 chunkFileNames 对应）。 */
const MOBILE_CHUNK_PREFIX = '/m/mobile/'
/** 前缀路由的注册路径：与 /m/api 一致，注册时不带尾斜杠。 */
const MOBILE_CHUNK_ROUTE = '/m/mobile'

/**
 * 一个 chunk 的磁盘路径。名字只接受构建产物那种形态（字母数字点划线 + .js），
 * 其它一律拒绝 —— 这条路由直接映射文件系统，任何 `..` 或子目录都是越界。
 */
function mobileChunkPath(name: string): string | undefined {
  if (!/^[A-Za-z0-9._-]+\.js$/.test(name) || name.includes('..')) return undefined
  return fileURLToPath(new URL('../lib/mobile/' + name, import.meta.url))
}

/** A package asset available to the host after a registry or git install. */
function mobileAssetPath(name: string): string {
  return fileURLToPath(new URL('../assets/' + name, import.meta.url))
}

/** The mobile page shell: self-contained, with no document-level user data. */
function pageHtml(bundleUrl: string, cssUrl?: string): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN" data-skin="claude" data-theme="light">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content">',
    '<meta name="theme-color" content="#ffffff">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-title" content="Dsh Palm">',
    '<link rel="manifest" href="/m/manifest.webmanifest">',
    '<link rel="apple-touch-icon" href="/m/apple-touch-icon.png">',
    '<script src="' + MOBILE_BOOT_SKIN_URL + '"></script>',
    ...(cssUrl === undefined ? [] : ['<link rel="stylesheet" href="' + cssUrl + '">']),
    '<title>远程访问</title>',
    '</head>',
    '<body>',
    '<div id="root"><main class="mobile mobile-empty" role="status"><span class="boot-dot" aria-hidden="true"></span><p class="mobile-muted">正在打开会话...</p></main></div>',
    '<script type="module" src="' + bundleUrl + '"></script>',
    '</body>',
    '</html>',
  ].join('')
}

/** The installable app identity and icon declarations for the /m scope. */
function manifestJson(): string {
  return JSON.stringify({
    id: MOBILE_ROOT,
    name: 'Dsh Palm',
    short_name: 'Dsh Palm',
    start_url: MOBILE_ROOT,
    scope: MOBILE_ROOT,
    display: 'standalone',
    // 启动画面与状态栏取默认皮肤（Claude）的底色；用户换皮肤后由 boot 脚本改 theme-color。
    background_color: '#ffffff',
    theme_color: '#ffffff',
    icons: [
      { src: '/m/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/m/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  }, null, 2)
}

/**
 * A static fallback that contains no paired-device, session, or workspace data.
 *
 * 2026-11-07（W1-8）：去掉内联 `<style>`，改由 `color-scheme` 让浏览器自己选配色。
 * 这页只在「宿主在、资源缺失」时出现，样式可有可无；而 CSP 的 `style-src 'self'`
 * 一旦保留 `'unsafe-inline'` 就等于没设——攻击者注入的样式可以覆盖界面、做点击劫持。
 * 代价：这页变成浏览器默认外观，可接受。
 */
function offlineHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="theme-color" content="#151424">',
    '<title>Dsh Palm</title>',
    '</head>',
    '<body><main><h1>Dsh Palm</h1><p>Cannot reach the running DSH host. Restore the connection and reopen the app.</p></main></body>',
    '</html>',
  ].join('')
}

/**
 * Content-Security-Policy for the /m/ surface. The page holds a full host
 * control cookie (paired device), so the CSP is the last line of defense
 * behind the renderer: even if a future rendering bug turns agent markdown
 * into script, the browser refuses it. Inline styles are refused too since
 * W1-8 (the stylesheet is a separate same-origin artifact); images may come
 * from `https:` (model-referenced URLs) plus data:/blob: for
 * pasted/compressed images; everything else is same-origin.
 *
 * 2026-11-07：`img-src` 去掉明文 `http:`。理由：公网入口是 https，混合内容本来就由浏览器
 * 拦着，留着 `http:` 只是给"中间人注入一张明文图"留口子；正文里的外链图基本都在 https 上。
 * **已知代价**：本地 `http://127.0.0.1:3080` 调试时，正文里若有人贴 `http://` 图片会显示不出来
 * —— 真遇到就给那个域名单独加白名单，不要整体退回 `http:`。
 */
const MOBILE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  /*
   * W1-8：`style-src` 从 `'self' 'unsafe-inline'` 收紧为 `'self'`。
   *
   * 前提已经齐了：样式表是独立产物（`/m/assets/app.css`，W1-1），页面不再注入
   * `<style>`，代码高亮输出的是 class 而不是行内色值，唯一的服务端内联样式
   * （离线兜底页）已删掉。React 的行内 `style={{}}` 走 CSSOM，不受 CSP 限制。
   *
   * 这条挡的是「注入一段样式」这一类攻击：覆盖界面骗点击、用伪元素盖住真实按钮
   * 做点击劫持、把内容移出视口。留 `'unsafe-inline'` 等于这些防护都不存在。
   */
  "style-src 'self'",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

/** Send a small static UTF-8 body with revalidation headers. */
function writeStatic(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, {
    'content-type': type + '; charset=utf-8',
    'cache-control': 'no-cache',
    'referrer-policy': 'no-referrer',
    'content-security-policy': MOBILE_CSP,
  })
  res.end(body)
}

/** Send the worker with the same scope it registers for, without HTTP caching. */
function writeServiceWorker(res: ServerResponse, body: string): void {
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-cache',
    'referrer-policy': 'no-referrer',
    'service-worker-allowed': MOBILE_ROOT,
  })
  res.end(body)
}

/** Send an encoded script body with revalidation headers. */
function writeEncoded(res: ServerResponse, body: Buffer, encoding: 'br' | 'gzip'): void {
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'content-encoding': encoding,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'vary': 'Accept-Encoding',
  })
  res.end(body)
}

/**
 * 发送一个按内容 hash 命名的代码 chunk（B 拆包）。
 *
 * 与入口包不同，chunk 的 URL 里带着构建产物的 hash，内容在发布期内不会变，
 * 所以可以给 cache-control: immutable —— 服务工和浏览器都能直接复用，重启宿主
 * 也不会让手机重复下载。压缩按 Accept-Encoding 现算一次并留在进程里。
 */
function writeChunkEncoded(res: ServerResponse, body: Buffer, encoding: 'br' | 'gzip' | undefined): void {
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'public, max-age=31536000, immutable',
    'referrer-policy': 'no-referrer',
    'vary': 'Accept-Encoding',
    ...(encoding === undefined ? {} : { 'content-encoding': encoding }),
  })
  res.end(body)
}

/** 发送独立样式表：URL 带内容 hash，可长期缓存。 */
function writeCssEncoded(res: ServerResponse, body: Buffer, encoding: 'br' | 'gzip' | undefined): void {
  res.writeHead(200, {
    'content-type': 'text/css; charset=utf-8',
    'cache-control': 'public, max-age=31536000, immutable',
    'referrer-policy': 'no-referrer',
    'vary': 'Accept-Encoding',
    ...(encoding === undefined ? {} : { 'content-encoding': encoding }),
  })
  res.end(body)
}

/** Whether one Accept-Encoding header lists a coding as its own token. */
function acceptsEncoding(header: string, coding: string): boolean {
  return header.split(',').some(entry => entry.trim().split(';')[0]?.trim().toLowerCase() === coding)
}

/** Send a PNG body without decoding it to UTF-8. */
function writePng(res: ServerResponse, status: number, body: Buffer): void {
  writeAsset(res, status, 'image/png', body)
}

/** Send one skin-asset body with the content type its extension implies. */
function writeAsset(res: ServerResponse, status: number, type: string, body: Buffer): void {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'public, max-age=31536000, immutable',
    'referrer-policy': 'no-referrer',
  })
  res.end(body)
}

/**
 * 皮肤素材路由（L2 素材转接层）：一条**前缀路由**，素材清单在请求时现读。
 *
 * 为什么不按清单铺精确路由：那样每加一套带图的皮肤都得重启宿主（2026-11-14 实测：
 * 图片从 404 变 200 要等重启）。改成请求时查清单后，加皮肤只需要构建 + 刷新页面。
 *
 * 安全边界全在 `resolveSkinAsset` 里，fail-closed：路径两段、文件名白名单、id 必须在
 * 清单里且 license + source 都有、file 必须列在该皮肤的 art[] 中；不满足直接 404。
 * 清单按 mtime 缓存，所以改 manifest.json 也不用重启。
 */
async function handleSkinAsset(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x')
  const resolved = resolveSkinAsset(url.pathname)
  if (resolved === null || !existsSync(resolved.path)) {
    writeStatic(res, 404, 'text/plain', 'asset not found')
    return
  }
  try {
    writeAsset(res, 200, resolved.type, await readFile(resolved.path))
  } catch {
    writeStatic(res, 500, 'text/plain', 'failed to read the asset')
  }
}

/** Canonicalize the old /m route while retaining pair and workspace query parameters. */
function redirectToMobileRoot(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/m', 'http://x')
  res.writeHead(308, {
    location: MOBILE_ROOT + url.search,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end()
}

/** 默认的 chunk 缓存上限（条目数）：比一次页面加载用到的 chunk 多得多。 */
export const MOBILE_CHUNK_CACHE_LIMIT = 24

/** 一个 chunk 的缓存条目：原始字节 + 已压好的变体，淘汰时一起丢掉。 */
interface ChunkCacheEntry {
  raw: Buffer
  br?: Buffer
  gzip?: Buffer
  /** 正在后台计算的编码；同一个编码并发请求只压一次。 */
  pending: Set<'br' | 'gzip'>
}

export interface MobileRoutesOptions {
  /** chunk 缓存的 LRU 条目上限；测试注入很小的值来验证淘汰。 */
  chunkCacheLimit?: number
  /**
   * 读 chunk 字节的实现，默认直接读磁盘。测试注入假实现，就能在不依赖磁盘上
   * 恰好有多少个 chunk、也不分配几兆内存的情况下验证缓存淘汰。
   */
  readChunk?: (name: string, path: string) => Promise<Buffer>
}

/**
 * Substitute the build hash into the service worker source before it is served.
 *
 * The worker's cache name carries this hash, which is what makes each build a
 * *different* worker: the browser only installs changed bytes, so without it a
 * bundle-only release never updates the worker and the activate cleanup never
 * runs (old caches then pile up against the same origin quota as the outbox).
 * Exported so the substitution is testable without booting a route handler.
 * @param template - on-disk worker source (contains `__BUILD_HASH__`).
 * @param buildHash - current mobile bundle hash.
 * @returns the source the phone should receive.
 */
export function serviceWorkerSource(template: string, buildHash: string): string {
  return template.replaceAll('__BUILD_HASH__', buildHash)
}

/**
 * Build the mobile page routes.
 * @returns Exact routes for the canonical page, static shell, and PWA assets.
 */
export function makeMobileRoutes(options: MobileRoutesOptions = {}): WebRoute[] {
  // The bundle is immutable for the process lifetime (a rebuild requires a
  // host restart), so the body is read from disk once, not per phone. The
  // content hash rides the page's bundle URL as `?v=<hash>`: the service
  // worker caches bundle responses under that versioned key, so repeat visits
  // skip the ~120 KB download while an upgrade (a new hash) fetches fresh
  // bytes automatically — no stale-bundle risk.
  let bundleBody: string | undefined
  let bundleGzip: Buffer | undefined
  let bundleBrotli: Buffer | undefined
  let bundleHash: string | undefined
  /** 上一次读到的 (mtime, size)：构建换过文件就重读，不必等宿主重启。 */
  let bundleStamp: string | undefined
  const ensureBundle = async (): Promise<{ body: string; hash: string } | undefined> => {
    const path = mobileBundlePath()
    if (!existsSync(path)) return undefined
    // 原来这份缓存认“进程内不变”，可实际上重建（pnpm build）随时会发生：不重启就
    // 一直下发旧 body + 旧 ?v=hash，手机端按旧 hash 取到的入口里引用的却是已经被
    // 清掉的分块（构建会删 lib/mobile 下的旧哈希文件），只能靠 404 兜底换壳子。
    // 用 (mtime, size) 当戳，文件一变就重读并重算 hash，页面自己就换新了。
    let stamp: string | undefined
    try {
      const stat = await statFile(path)
      stamp = String(stat.mtimeMs) + ':' + String(stat.size)
    } catch {
      return undefined
    }
    if (bundleBody !== undefined && bundleHash !== undefined && stamp === bundleStamp) {
      return { body: bundleBody, hash: bundleHash }
    }
    const rebuilt = bundleBody !== undefined
    try {
      bundleBody = await readFile(path, 'utf8')
    } catch {
      return undefined
    }
    bundleStamp = stamp
    bundleHash = createHash('sha1').update(bundleBody).digest('hex').slice(0, 8)
    // 编码副本跟着失效：否则新 body 配旧 gzip/brotli 字节。首次加载由外层
    // warmEncodings 自己算，这里只补"重建之后"的那一次。
    bundleGzip = undefined
    bundleBrotli = undefined
    if (rebuilt) void warmEncodings().catch(() => undefined)
    return { body: bundleBody, hash: bundleHash }
  }
  // Warm the encoded copies off the request path. Brotli quality 11 needs ~1 s
  // for the ~560 KB bundle; paid lazily it lands on the first phone request
  // after a restart (measured 2.8 s end to end through the tunnel, 0.15 s warm).
  // The async API runs on the thread pool, so startup is not blocked either.
  const warmEncodings = async (): Promise<void> => {
    const bundle = await ensureBundle()
    if (bundle === undefined) return
    const raw = Buffer.from(bundle.body, 'utf8')
    if (bundleGzip === undefined) bundleGzip = gzipSync(raw)
    if (bundleBrotli !== undefined) return
    bundleBrotli = await new Promise<Buffer>((resolve, reject) => {
      brotliCompress(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }, (error, result) => {
        if (error !== null) reject(error)
        else resolve(result)
      })
    })
  }
  void warmEncodings().catch(() => undefined)

  // 独立样式表：与 bundle 同样按 (mtime,size) 重读，构建换过文件不必重启宿主。
  // 页面链接里带内容 hash，所以响应可以给 immutable。
  let cssBody: Buffer | undefined
  let cssHash: string | undefined
  let cssGzip: Buffer | undefined
  let cssBrotli: Buffer | undefined
  let cssStamp: string | undefined
  const ensureCss = async (): Promise<{ body: Buffer; hash: string } | undefined> => {
    const path = mobileCssPath()
    if (!existsSync(path)) return undefined
    let stamp: string
    try {
      const stat = await statFile(path)
      stamp = String(stat.mtimeMs) + ':' + String(stat.size)
    } catch {
      return undefined
    }
    if (cssBody !== undefined && cssHash !== undefined && stamp === cssStamp) {
      return { body: cssBody, hash: cssHash }
    }
    try {
      cssBody = await readFile(path)
    } catch {
      return undefined
    }
    cssStamp = stamp
    cssHash = createHash('sha1').update(cssBody).digest('hex').slice(0, 8)
    cssGzip = undefined
    cssBrotli = undefined
    return { body: cssBody, hash: cssHash }
  }
  const handleCss = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const css = await ensureCss()
    if (css === undefined) {
      writeStatic(res, 404, 'text/plain', 'mobile stylesheet not built: run pnpm --filter @eternalloveone/dsh-palm build')
      return
    }
    const accept = (req.headers['accept-encoding'] || '').toString()
    if (acceptsEncoding(accept, 'br')) {
      if (cssBrotli === undefined) {
        cssBrotli = brotliCompressSync(css.body, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
        })
      }
      writeCssEncoded(res, cssBrotli, 'br')
      return
    }
    if (acceptsEncoding(accept, 'gzip')) {
      if (cssGzip === undefined) cssGzip = gzipSync(css.body)
      writeCssEncoded(res, cssGzip, 'gzip')
      return
    }
    writeCssEncoded(res, css.body, undefined)
  }

  const handlePage = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const bundle = await ensureBundle()
    if (bundle === undefined) {
      writeStatic(res, 503, 'text/plain', 'mobile bundle not built: run pnpm --filter @eternalloveone/dsh-palm build')
      return
    }
    const css = await ensureCss()
    const cssUrl = css === undefined ? undefined : MOBILE_CSS_URL + '?v=' + css.hash
    writeStatic(res, 200, 'text/html', pageHtml(MOBILE_BUNDLE_URL + '?v=' + bundle.hash, cssUrl))
  }
  const handleBootSkin = (_req: IncomingMessage, res: ServerResponse): void => {
    writeStatic(res, 200, 'text/javascript', bootSkinScript())
  }
  const handleManifest = (_req: IncomingMessage, res: ServerResponse): void => {
    writeStatic(res, 200, 'application/manifest+json', manifestJson())
  }
  const handleOffline = (_req: IncomingMessage, res: ServerResponse): void => {
    writeStatic(res, 200, 'text/html', offlineHtml())
  }

  const handleBundle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const bundle = await ensureBundle()
    if (bundle === undefined) {
      writeStatic(res, 503, 'text/plain', 'mobile bundle not built: run pnpm --filter @eternalloveone/dsh-palm build')
      return
    }
    // Local patch (2026-08-23): compress the mobile bundle so phones on weak
    // links load /m/ reliably instead of timing out. Brotli first — the phone
    // app is ~624 KB raw / ~168 KB gzip / ~139 KB brotli after minification —
    // with gzip as the universal fallback. Both are computed once per process:
    // the bundle is immutable for the process lifetime.
    const accept = (req.headers['accept-encoding'] || '').toString()
    if (acceptsEncoding(accept, 'br')) {
      if (bundleBrotli === undefined) {
        bundleBrotli = brotliCompressSync(Buffer.from(bundle.body, 'utf8'), {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
        })
      }
      writeEncoded(res, bundleBrotli, 'br')
      return
    }
    if (acceptsEncoding(accept, 'gzip')) {
      if (bundleGzip === undefined) bundleGzip = gzipSync(Buffer.from(bundle.body, 'utf8'))
      writeEncoded(res, bundleGzip, 'gzip')
      return
    }
    writeStatic(res, 200, 'text/javascript', bundle.body)
  }

  let workerTemplate: string | undefined
  const handleWorker = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (workerTemplate === undefined) {
      const path = mobileAssetPath('mobile-service-worker.js')
      if (!existsSync(path)) {
        writeStatic(res, 503, 'text/plain', 'mobile service worker not found')
        return
      }
      try {
        workerTemplate = await readFile(path, 'utf8')
      } catch {
        writeStatic(res, 500, 'text/plain', 'failed to read the mobile service worker')
        return
      }
    }
    // The build hash rides the served bytes so every build ships a *different*
    // worker: that is what makes the browser install it and run the activate
    // cleanup (the old hardcoded cache name meant bundle-only releases never
    // updated the worker and old caches never went away). Substituted per
    // request, so a rebuild is picked up without a host restart.
    const buildHash = (await ensureBundle())?.hash ?? 'dev'
    writeServiceWorker(res, serviceWorkerSource(workerTemplate, buildHash))
  }

  const makeIconHandler = (asset: string): WebRoute['handler'] => async (_req, res) => {    const path = mobileAssetPath(asset)
    if (!existsSync(path)) {
      writeStatic(res, 404, 'text/plain', asset + ' not found')
      return
    }
    try {
      writePng(res, 200, await readFile(path))
    } catch {
      writeStatic(res, 500, 'text/plain', 'failed to read ' + asset)
    }
  }

  // 拆包 chunk（B）：按内容 hash 命名，读盘一次后留在进程里，压缩在后台算。
  //
  // 以前首个请求会在请求路径上同步跑 brotli q11（每个 chunk 0.3–2 秒）：手机
  // 刚切到新构建（缓存全冷）时，宿主的整个事件循环被卡住，桌面端的 SSE 流也跟
  // 着停摆。现在请求直接回原始字节，压缩丢给线程池；下一次请求（刷新、另一个
  // tab）就能命中压缩副本，已经压好的编码照旧复用 —— Content-Encoding 只在
  // 字节真的是那个编码时才写。
  //
  // 缓存在这里同时有界：条目按 LRU 保留最近用到的 N 个，原始字节和已压好的变
  // 体一起淘汰。之前只增不减：每重建一次，进程里就多留一份全部 chunk，长期运
  // 行的宿主内存只涨不降。
  const chunkCache = new Map<string, ChunkCacheEntry>()
  const chunkCacheLimit = Math.max(1, options.chunkCacheLimit ?? MOBILE_CHUNK_CACHE_LIMIT)
  const readChunk = options.readChunk ?? (async (_name: string, path: string): Promise<Buffer> => await readFile(path))
  const evictChunkCache = (): void => {
    while (chunkCache.size > chunkCacheLimit) {
      const oldest = chunkCache.keys().next()
      if (oldest.done === true) return
      chunkCache.delete(oldest.value)
    }
  }
  /** 后台压缩：结果只在条目仍留在缓存里时写回（期间可能已被淘汰）。 */
  const warmChunkEncoding = (name: string, entry: ChunkCacheEntry, coding: 'br' | 'gzip'): void => {
    if (entry.pending.has(coding)) return
    entry.pending.add(coding)
    const finish = (result: Buffer | undefined): void => {
      entry.pending.delete(coding)
      // 淘汰后同名 chunk 也可能是重建后的另一份内容，旧结果不能塞回缓存。
      if (result === undefined || chunkCache.get(name) !== entry) return
      if (coding === 'br') entry.br = result
      else entry.gzip = result
    }
    if (coding === 'br') {
      brotliCompress(entry.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }, (error, result) => {
        finish(error === null ? result : undefined)
      })
      return
    }
    gzip(entry.raw, (error, result) => {
      finish(error === null ? result : undefined)
    })
  }
  const handleChunk = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    const name = decodeURIComponent(pathname.slice(MOBILE_CHUNK_PREFIX.length))
    const path = mobileChunkPath(name)
    if (path === undefined) {
      writeStatic(res, 404, 'text/plain', 'chunk not found')
      return
    }
    let entry = chunkCache.get(name)
    if (entry === undefined) {
      let raw: Buffer
      try {
        raw = await readChunk(name, path)
      } catch {
        writeStatic(res, 404, 'text/plain', 'chunk not found')
        return
      }
      entry = { raw, pending: new Set() }
      chunkCache.set(name, entry)
      evictChunkCache()
    } else {
      // LRU：命中即移到队尾，淘汰永远从队首（最久没用）开始。
      chunkCache.delete(name)
      chunkCache.set(name, entry)
    }
    const accept = (req.headers['accept-encoding'] || '').toString()
    const wanted: Array<'br' | 'gzip'> = []
    if (acceptsEncoding(accept, 'br')) wanted.push('br')
    if (acceptsEncoding(accept, 'gzip')) wanted.push('gzip')
    for (const coding of wanted) {
      const body = coding === 'br' ? entry.br : entry.gzip
      if (body === undefined) continue
      writeChunkEncoded(res, body, coding)
      return
    }
    // 没有现成的编码副本：先发原始字节，压缩在后台补齐（绝不在这里同步压缩）。
    const preferred = wanted[0]
    if (preferred !== undefined) warmChunkEncoding(name, entry, preferred)
    writeChunkEncoded(res, entry.raw, undefined)
  }

  return [
    { kind: 'exact', path: '/m', handler: redirectToMobileRoot },
    { kind: 'exact', path: MOBILE_ROOT, handler: handlePage },
    { kind: 'exact', path: MOBILE_BUNDLE_URL, handler: handleBundle },
    { kind: 'exact', path: MOBILE_CSS_URL, handler: handleCss },
    { kind: 'exact', path: MOBILE_BOOT_SKIN_URL, handler: handleBootSkin },
    { kind: 'exact', path: MOBILE_MANIFEST_URL, handler: handleManifest },
    { kind: 'exact', path: MOBILE_WORKER_URL, handler: handleWorker },
    { kind: 'exact', path: MOBILE_OFFLINE_URL, handler: handleOffline },
    { kind: 'exact', path: '/m/apple-touch-icon.png', handler: makeIconHandler('apple-touch-icon.png') },
    { kind: 'exact', path: '/m/icon-192.png', handler: makeIconHandler('mobile-icon-192.png') },
    { kind: 'exact', path: '/m/icon-512.png', handler: makeIconHandler('mobile-icon-512.png') },
    { kind: 'exact', path: '/m/running-whale.png', handler: makeIconHandler('running-whale.png') },
    { kind: 'prefix', path: SKIN_ASSET_ROUTE, handler: handleSkinAsset },
    { kind: 'prefix', path: MOBILE_CHUNK_ROUTE, handler: handleChunk },
  ]
}
