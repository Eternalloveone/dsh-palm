// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPerformanceBudget } from '../../../tools/mobile-perf/perf-budget.mjs'
import { installInputLatencyProbe } from '../../../tools/mobile-perf/input-probe.mjs'
import { selectIdlePerformanceSession } from '../../../tools/mobile-perf/session-selection.mjs'

describe('mobile performance gate safeguards', () => {
  it('rejects a missing budget instead of silently relaxing to defaults', async () => {
    const missing = join(tmpdir(), `dsh-perf-budget-${Date.now()}.json`)
    await expect(loadPerformanceBudget(missing)).rejects.toThrow(/performance budget/i)
  })

  it('rejects malformed metric limits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-perf-budget-'))
    const file = join(directory, 'budget.json')
    try {
      await writeFile(file, JSON.stringify({ firstContentMs: 2000, scrollFps: 55, inputLatencyMs: 'fast' }))
      await expect(loadPerformanceBudget(file)).rejects.toThrow(/inputLatencyMs/i)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('loads the committed, tighter performance budget', async () => {
    const path = join(process.cwd(), '..', '..', 'tools', 'mobile-perf', 'budget.json')
    const budget = await loadPerformanceBudget(path)
    expect(budget.firstContentMs).toBeLessThan(6000)
    expect(budget.scrollFps).toBeGreaterThan(40)
    expect(budget.inputLatencyMs).toBeLessThan(120)
  })

  it('chooses only a session whose live turn state is explicitly idle', async () => {
    const checked: string[] = []
    const selected = await selectIdlePerformanceSession(['long-running', 'medium-unknown', 'short-idle'], async (id: string) => {
      checked.push(id)
      if (id === 'long-running') return { value: { running: true } }
      if (id === 'medium-unknown') return { value: { turn: {} } }
      return { value: { running: false } }
    })

    expect(selected).toBe('short-idle')
    expect(await selectIdlePerformanceSession([], async () => ({ running: false }), 'direct')).toBe('direct')
    expect(checked).toEqual(['long-running', 'medium-unknown', 'short-idle'])
  })

  it('rejects an explicitly selected running or unknown session', async () => {
    await expect(selectIdlePerformanceSession(['selected'], async () => ({
      value: { running: true },
    }), 'selected')).rejects.toThrow(/idle/i)
    await expect(selectIdlePerformanceSession(['selected'], async () => undefined, 'selected')).rejects.toThrow(/idle/i)
  })

  it('measures keydown to the React-owned send-button state without editing textarea.value', async () => {
    document.body.innerHTML = '<textarea class="chat-input"></textarea><button class="chat-send" disabled></button>'
    const input = document.querySelector('textarea')!
    const button = document.querySelector<HTMLButtonElement>('.chat-send')!
    expect(installInputLatencyProbe()).toBe(true)
    const probe = (window as Window & { __palmPerfInputProbe?: { samples: number[]; dispose: () => void } }).__palmPerfInputProbe!

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))
    expect(input.value).toBe('')
    button.disabled = false
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(probe.samples).toHaveLength(0)
    button.disabled = true
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))
    input.value = 'x'
    button.disabled = false
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(probe.samples).toHaveLength(1)
    expect(probe.samples[0]).toBeGreaterThanOrEqual(0)
    probe.dispose()
  })

  it('refuses to start a measurement when the send control is already enabled', () => {
    document.body.innerHTML = '<textarea class="chat-input"></textarea><button class="chat-send"></button>'
    expect(installInputLatencyProbe()).toBe(false)
  })
})
