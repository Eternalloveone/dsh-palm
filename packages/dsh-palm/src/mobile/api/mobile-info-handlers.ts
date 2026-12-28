/**
 * `mobile.*` 的信息查询类处理器（P2：逐方法外移，原位调用）。
 *
 * 三个都是只读的本地实现，不经过宿主 ApiProxy 的业务域：
 * - `commands`：斜杠命令目录（会话作用域解析 agent 视图）；
 * - `gitSummary`：某个目录的只读仓库摘要（不是 git 仓库是正常答案，不是错误）；
 * - `latestVersion`：关于页的更新检查（registry 不可达时给稳定拒绝，绝不挂起）。
 *
 * @module dsh-palm/mobile/api/mobile-info-handlers
 */
import type { ServerResponse } from 'node:http'
import pkg from '../../../package.json'
import { sessionCommands, type CommandDeps } from '../../host/session-commands.ts'
import { fetchLatestVersion, isNewerVersion } from '../../latest-version.ts'
import { readGitSummary } from '../../mobile-git.ts'
import { writeJson } from '../../http.ts'

/** 包名（更新检查用）。 */
const PACKAGE_NAME = '@eternalloveone/dsh-palm'

/** 命令目录处理器上下文。 */
export interface CommandsContext {
  res: ServerResponse
  parsed: { payload?: unknown }
  rpcId: string
  deps: unknown
}

export async function mobileCommands({ res, parsed, rpcId, deps }: CommandsContext): Promise<void> {
  const body = parsed.payload as { sessionId?: unknown } | undefined
  const controller = new AbortController()
  res.on('close', () => { if (!res.writableEnded) controller.abort() })
  try {
    const items = await sessionCommands(deps as CommandDeps, typeof body?.sessionId === 'string' ? body.sessionId : undefined, controller.signal)
    writeJson(res, 200, { type: 'server-response', rpcId, result: { ok: true, value: { items } } })
  } catch {
    writeJson(res, 200, { type: 'server-response', rpcId,
      result: { ok: false, error: { code: 'commands-unavailable', message: '无法读取当前会话命令，请重试' } } })
  }
}

/** git 摘要处理器上下文。 */
export interface GitSummaryContext {
  res: ServerResponse
  parsed: { payload?: unknown }
  rpcId: string
}

/** 读一个目录的 git 摘要（非仓库返回「不是仓库」，不是错误）。 */
export async function mobileGitSummary(ctx: GitSummaryContext): Promise<void> {
  const { res, parsed, rpcId } = ctx
  const payload = parsed.payload as { cwd?: unknown } | undefined
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : ''
  if (cwd === '') {
    writeJson(res, 200, {
      type: 'server-response',
      rpcId,
      result: { ok: false, error: { code: 'invalid-argument', message: '缺少目录' } },
    })
    return
  }
  const summary = await readGitSummary(cwd)
  writeJson(res, 200, {
    type: 'server-response',
    rpcId,
    result: { ok: true, value: summary },
  })
}

/** 更新检查处理器上下文。 */
export interface LatestVersionContext {
  res: ServerResponse
  rpcId: string
}

/** 查 npm registry 的最新版本，并与当前版本比较。 */
export async function mobileLatestVersion(ctx: LatestVersionContext): Promise<void> {
  const { res, rpcId } = ctx
  const latest = await fetchLatestVersion(PACKAGE_NAME)
  if (latest === undefined) {
    writeJson(res, 200, {
      type: 'server-response',
      rpcId,
      result: { ok: false, error: { code: 'network', message: '无法连接 npm registry，请稍后重试' } },
    })
    return
  }
  writeJson(res, 200, {
    type: 'server-response',
    rpcId,
    result: {
      ok: true,
      value: { latest, isNewer: isNewerVersion(latest, pkg.version) },
    },
  })
}
