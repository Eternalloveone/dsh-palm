import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
function resolvePlaywright() {
  const name = process.env.PALM_PLAYWRIGHT?.trim()
  if (name) return require.resolve(name.startsWith('file:') ? fileURLToPath(name) : name)
  try { return require.resolve('playwright') } catch {
    // 兼容原来使用本地已安装 Playwright 的工作站，不固定用户名或盘符。
    return require.resolve(join(homedir(), '.dsh', 'skills', 'feishu-report', 'node_modules', 'playwright'))
  }
}

export const pw = (await import(pathToFileURL(resolvePlaywright()).href)).default
export function launchBrowser(headed = false) {
  const executablePath = process.env.PALM_CHROMIUM
  return pw.chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: !headed })
}
