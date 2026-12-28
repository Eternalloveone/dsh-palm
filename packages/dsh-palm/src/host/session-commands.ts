import { exactEntry, type SlashEntry } from '../commands/slash.ts'
import { resolveCommandDirectory, type CommandRegistry } from './commands-goals.ts'

import { resolveSessionAgent, type SessionAgentDeps } from './session-agent.ts'

export interface CommandDeps extends SessionAgentDeps {
  commands?: CommandRegistry | undefined
}

async function skills(deps: CommandDeps, sessionId: string | undefined, signal: AbortSignal): Promise<SlashEntry[]> {
  const catalog = deps.sessionServices?.catalog
  if (!sessionId || !catalog) return []
  const result = await catalog.list({ sessionId }, signal)
  // The host's skill gesture parser only recognizes lower-case, hyphenated names.
  return result.skills.filter(item => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name)).map(({ name, description }) => ({ name, description, kind: 'skill' }))
}

const client: SlashEntry[] = [
  { name: 'model', description: '选择当前会话的模型', kind: 'client' },
  { name: 'file', description: '浏览并引用工作区文件', kind: 'client' },
]

export async function sessionCommands(deps: CommandDeps, id: string | undefined, signal: AbortSignal) {
  const agent = await resolveSessionAgent(deps, id)
  const entries = resolveCommandDirectory(deps.commands, { get: () => agent }, id)
  const items = new Map<string, SlashEntry>(entries.map(item => [item.name, item]))
  for (const entry of [...client, ...await skills(deps, id, signal)]) {
    if (!items.has(entry.name)) items.set(entry.name, entry)
  }
  return [...items.values()]
}

export async function executeSlash(deps: CommandDeps, id: string | undefined, line: string | undefined, signal: AbortSignal) {
  const token = line && /^\/([^\s/]+)(?=\s|$)/.exec(line)?.[1]
  if (!token || !line || !id) return { matched: false }
  const agent = await resolveSessionAgent(deps, id)
  if (agent == null) return { matched: false }
  const entries = resolveCommandDirectory(deps.commands, { get: () => agent }, id)
  const entry = exactEntry(entries, token)
  // The runtime is authoritative even on hosts with a partial discovery API.
  const canonical = entry ? '/' + entry.name + line.slice(token.length + 1) : line
  signal.throwIfAborted()
  const execution = await deps.commands?.execute(agent, canonical, [], signal)
  if (!execution) {
    if (!entry && !client.some(row => row.name === token) && (await skills(deps, id, signal)).some(row => row.name === token)) {
      return { matched: true, skill: true }
    }
    return { matched: false }
  }
  const { kind, text } = execution.result
  return { matched: true, kind, ...(text === undefined ? {} : { text }) }
}
