/** Shared by the picker, typed commands and host dispatch. */
export interface SlashEntry {
  name: string
  description: string
  input?: { hint?: string }
  kind?: 'client' | 'skill'
}

const aliases = new Map(Object.entries({
  goal: '目标', plan: '计划', compact: '压缩', feedback: '反馈', permission: '权限',
  export: '导出', model: '模型', file: '文件', 'find-plugin': '查找插件',
}))

const help = new Map(Object.entries({
  goal: '设置或查看长期目标', plan: '进入计划模式，输入 off 退出', compact: '压缩较早的对话记录',
  feedback: '提交本次会话的反馈', permission: '选择沙箱与审批权限', export: '导出当前会话日志',
  'find-plugin': '查找可用插件',
}))

export function descriptionFor(item: SlashEntry): string {
  return item.kind ? item.description : help.get(item.name) ?? item.description
}

export function localPanel(token: string) {
  for (const name of ['file', 'model', 'permission'] as const) {
    if (token === name || token === aliases.get(name)) return name
  }
}

export function aliasFor(entry: SlashEntry): string | undefined {
  return entry.kind === 'skill' ? undefined : aliases.get(entry.name)
}

export function exactEntry(items: readonly SlashEntry[], token: string): SlashEntry | undefined {
  return items.find(item => item.name === token) ?? items.find(item => aliasFor(item) === token)
}

export function typedCommand(items: readonly SlashEntry[] | undefined, input: string) {
  const parts = /^\/([^\s/]+)[ \u00a0]+([\s\S]*)$/.exec(input)
  if (parts === null || !items) return
  const item = exactEntry(items, parts[1]!)
  if (item && item.kind !== 'client') return { name: item.name, argument: parts[2] ?? '' }
}

export function suggestions(items: readonly SlashEntry[], query: string): SlashEntry[] {
  const term = query.trim().replace(/^\//, '').toLowerCase()
  const rank = (item: SlashEntry): number => {
    const keys = [item.name.toLowerCase(), aliasFor(item) ?? '']
    if (keys.some(key => key.startsWith(term))) return 0
    if (keys.some(key => key.includes(term))) return 1
    if (descriptionFor(item).includes(term) || item.description.toLowerCase().includes(term)) return 2
    let pos = 0
    for (const letter of keys[0]!) if (letter === term[pos]) pos++
    return pos === term.length ? 3 : 4
  }
  return items.map(item => ({ item, score: rank(item) })).filter(row => row.score < 4)
    .sort((a, b) => a.score - b.score).map(row => row.item)
}
