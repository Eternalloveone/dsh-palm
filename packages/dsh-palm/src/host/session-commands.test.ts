import { describe, expect, it, vi } from 'vitest'
import { suggestions, typedCommand } from '../commands/slash.ts'
import { executeSlash, sessionCommands } from './session-commands.ts'

const signal = new AbortController().signal
function fixture() {
  const agent = { id: 'cold' }
  const execute = vi.fn(async (_agent: unknown, line: string) => line.split(' ')[0] === '/plan'
    ? { commandId: '1', result: { kind: 'success' } } : undefined)
  const controller = { resolveAgent: vi.fn(async () => ({ agent })) }
  const catalog = { list: vi.fn(async () => ({ skills: [
    { name: 'check', description: '检查', path: 'private', modelInvocable: false },
    { name: 'plan', description: 'conflict' },
  ] })) }
  const commands = {
    list: (scope: unknown) => scope === agent ? [{ name: 'plan', description: '计划', input: { hint: '[off]' } }] : [],
    execute,
  }
  return { agent, execute, controller, catalog, deps: { commands, sessionServices: { catalog, controller } } }
}

describe('session slash commands', () => {
  it('resolves cold sessions, projects only public skill fields and prefers registered commands', async () => {
    const { deps, catalog, controller } = fixture()
    const items = await sessionCommands(deps, 'cold', signal)
    expect(controller.resolveAgent).toHaveBeenCalledWith('cold')
    expect(catalog.list).toHaveBeenCalledWith({ sessionId: 'cold' }, signal)
    expect(items.map(item => item.name)).toEqual(['plan', 'model', 'file', 'check'])
    expect(items.at(-1)).toEqual({ name: 'check', description: '检查', kind: 'skill' })
    expect(typedCommand(items, '/计划 off')).toEqual({ name: 'plan', argument: 'off' })
    expect(suggestions(items, '/pln')[0]?.name).toBe('plan')
    expect(suggestions(items, '检查')[0]?.name).toBe('check')
  })
  it('dispatches the canonical command with the original arguments against the resolved agent', async () => {
    const { deps, execute, agent, catalog } = fixture()
    expect(await executeSlash(deps, 'cold', '/计划 off', signal)).toEqual({ matched: true, kind: 'success' })
    expect(execute).toHaveBeenCalledWith(agent, '/plan off', [], signal)
    expect(catalog.list).not.toHaveBeenCalled()
  })
  it('only authorizes a freshly confirmed skill and never executes a fuzzy match', async () => {
    const { deps, execute, catalog } = fixture()
    expect(await executeSlash(deps, 'cold', '/check arg', signal)).toEqual({ matched: true, skill: true })
    catalog.list.mockResolvedValue({ skills: [] })
    for (const line of ['/check arg', '/pln', '/unknown secret', '/model', '/', '/plan/file']) {
      expect(await executeSlash(deps, 'cold', line, signal)).toEqual({ matched: false })
    }
    expect(execute.mock.calls.some(([, line]) => line === '/plan')).toBe(false)
  })
  it('fails closed if the requested session cannot be opened', async () => {
    const { deps, execute } = fixture()
    const missing = { ...deps, sessionServices: { controller: { resolveAgent: async () => ({ error: 'missing' }) } } }
    await expect(sessionCommands(missing, 'missing', signal)).rejects.toThrow()
    await expect(executeSlash(missing, 'missing', '/plan', signal)).rejects.toThrow()
    expect(execute).not.toHaveBeenCalled()
  })
})
