import { useState } from 'react'
import pkg from '../../../../package.json'
import { GitHubIcon } from '../../components/icons.tsx'
import { latestVersion } from '../../data/diag.ts'
import { BUILD_HASH } from '../../platform/build-info.ts'
import { Button } from '../../ui/primitives.tsx'

// Keep notes in the page bundle. A cached page must describe its own release.
const highlights: Readonly<Record<string, readonly string[]>> = {
  '2.2.0': [
    '任务页集中显示待审批、待回答和待核实的会话。遇到「离线消息待核实」，先点「核实送达」再决定是否重试。',
    '输入框更紧凑，保留皮肤和鲸鱼尾动效。输入 / 查看斜杠命令和技能。编辑消息时可换行，发送失败后保留原文。',
    '多目录工作区可展开看路径。长按会话选「在 DSH 置顶」可同步到桌面。',
    '搜索结果按会话计数。查看早期命中后，可点「加载中间消息」补齐历史。上翻长对话时更好地保持阅读位置。',
    '运行时可选排队、插话或中断，停止本轮需要再次确认。DSH 支持时可点「继续执行」恢复队列。',
  ],
}

type Check = Awaited<ReturnType<typeof latestVersion>>

function describeVersion({ latest, isNewer }: Check, installed: string): string {
  const label = `npm 最新版 ${latest}`
  if (latest === installed) return `${label}，与本机版本一致。`
  if (isNewer) return `${label}，可在桌面端 DSH 升级插件。`
  // The host compares numeric releases only. Avoid guessing prerelease order.
  const stable = /^\d+\.\d+\.\d+$/
  return stable.test(installed) && stable.test(latest) ? `${label}，本机版本较新。` : label
}

export function AboutVersion({ hostVersion }: { hostVersion: string | undefined }) {
  const [check, setCheck] = useState<Check | 'busy' | 'failed'>()
  const notes = highlights[pkg.version]
  const mismatch = hostVersion !== undefined && hostVersion !== pkg.version
  const query = async (): Promise<void> => {
    setCheck('busy')
    try {
      setCheck(await latestVersion())
    } catch {
      setCheck('failed')
    }
  }

  return (
    <article className="settings-field">
      <header>
        <strong>掌上 DSH</strong>
        <span>本机版本 {pkg.version} · 构建 {BUILD_HASH ?? '无法读取'}</span>
      </header>
      {mismatch && (
        <p role="status">宿主版本 {hostVersion} 与当前页面不同。请先保存草稿，等本页暂存的消息发出后再刷新。</p>
      )}
      <div className="sheet-confirm-actions">
        <Button type="button" className="mobile-button" disabled={check === 'busy'} onClick={() => { void query() }}>
          {check === 'busy' ? '检查中…' : '检查更新'}
        </Button>
        <a className="sheet-icon-link" href="https://github.com/Eternalloveone/dsh-palm"
          target="_blank" rel="noopener noreferrer" aria-label="打开 GitHub 仓库" title="打开 GitHub 仓库">
          <GitHubIcon width={20} height={20} />
        </a>
      </div>
      {check && check !== 'busy' && (
        <p role="status">
          {check === 'failed' ? '暂时无法查询 npm 版本，请稍后重试。'
            : mismatch ? `npm 最新版 ${check.latest}` : describeVersion(check, pkg.version)}
        </p>
      )}
      {notes && (
        <section className="settings-card" aria-label="本版更新">
          <h3>本版更新</h3>
          <ul>{notes.map(note => <li key={note}>{note}</li>)}</ul>
        </section>
      )}
    </article>
  )
}
