/**
 * 设置页（settings 组）：热区、分区齐全、开关真的能切且能切回。
 *
 * 铁律：任何「切换」类用例必须自己切回原值，否则会污染用户真机配置。
 *
 * 2026-11-08 起设置入口在聊天页的会话抽屉底部（工具卡最后一行），不再有独立的列表页入口。
 */
import { openDrawer, openSettings } from '../lib/harness.mjs'

export default [
  {
    id: 'settings.opens',
    group: 'settings',
    surface: 'chat',
    title: '设置页能打开且分区齐全',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openSettings(page)
      const text = await page.evaluate(() => (document.body.innerText ?? '').replace(/\s+/g, ' '))
      for (const section of ['外观', '对话', '其他']) {
        ctx.assert(text.includes(section), `设置页缺少「${section}」分区`)
      }
      return '外观/对话/其他 都在'
    },
  },
  {
    id: 'settings.switch-tap-size',
    group: 'settings',
    surface: 'chat',
    title: '设置开关热区 ≥ 30px',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openSettings(page)
      const heights = await page.evaluate(() =>
        [...document.querySelectorAll('[role="switch"]')].map(el => Math.round(el.getBoundingClientRect().height)),
      )
      ctx.atLeast(heights.length, 1, '开关数量')
      for (const height of heights) ctx.atLeast(height, 30, `开关高度（${heights.join(',')}）`)
      return `${heights.join(',')}`
    },
  },
  {
    id: 'settings.switch-shape',
    group: 'settings',
    surface: 'chat',
    title: '开关形状：轨道是胶囊、滑钮垂直居中',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openSettings(page)
      const shapes = await page.evaluate(() => [...document.querySelectorAll('[role="switch"]')].map(el => {
        const rect = el.getBoundingClientRect()
        // 当前实现：可点的按钮是 44×44 透明块（radius 0），胶囊轨道画在 ::before（44×32），
        // 滑钮画在 ::after（20×20）。所以"轨道是胶囊"要量 ::before，不是按钮本身。
        const track = getComputedStyle(el, '::before')
        const knob = getComputedStyle(el, '::after')
        const radius = parseFloat(track.borderRadius)
        const trackHeight = parseFloat(track.height)
        const knobTop = parseFloat(knob.top)
        const knobHeight = parseFloat(knob.height)
        const match = /matrix\(1, 0, 0, 1, [\d.-]+, ([-\d.]+)\)/.exec(knob.transform)
        const shiftY = match === null ? 0 : Number(match[1])
        const knobCenter = knobTop + shiftY + knobHeight / 2
        return { width: Math.round(rect.width), height: Math.round(rect.height), radius, trackHeight, knobCenter: Math.round(knobCenter * 10) / 10, trackCenter: Math.round(rect.height / 2 * 10) / 10 }
      }))
      ctx.assert(shapes.length > 0, '没有开关')
      for (const shape of shapes) {
        ctx.assert(shape.trackHeight > 0, `量不到轨道高度（按钮 ${shape.width}x${shape.height}）`)
        ctx.assert(Math.abs(shape.radius - shape.trackHeight / 2) <= 1, `轨道不是胶囊：radius=${shape.radius} trackHeight=${shape.trackHeight}`)
        ctx.assert(Math.abs(shape.knobCenter - shape.trackCenter) <= 1.5, `滑钮不居中：knob=${shape.knobCenter} track=${shape.trackCenter}`)
      }
      return `${shapes.length} 个开关几何正常`
    },
  },
  {
    id: 'settings.switch-toggles',
    group: 'settings',
    surface: 'chat',
    title: '开关能切换且能切回原值',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openSettings(page)
      const sw = page.locator('[role="switch"]').first()
      ctx.assert((await sw.count()) > 0, '没有开关')
      const before = await sw.getAttribute('aria-checked')
      await sw.click()
      await page.waitForTimeout(500)
      const mid = await sw.getAttribute('aria-checked')
      await sw.click()
      await page.waitForTimeout(500)
      const after = await sw.getAttribute('aria-checked')
      ctx.assert(before !== mid, `点了开关没有变化（${before} → ${mid}）`)
      ctx.equals(after, before, `没有切回原值（${mid} → ${after}）`)
      return `${before} → ${mid} → ${after}`
    },
  },
  {
    id: 'settings.usage-row',
    group: 'settings',
    surface: 'chat',
    title: '抽屉的用量入口显示用量或余额标签',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openDrawer(page)
      const row = page.locator('.palm-drawer-tool', { hasText: '用量' }).first()
      ctx.assert((await row.count()) > 0, '抽屉里没有用量入口')
      const text = (await row.innerText()).replace(/\s+/g, ' ').trim()
      ctx.assert(!/NaN|undefined|请求失败/.test(text), '用量入口显示异常')
      const detail = (await row.locator('small').innerText()).trim()
      ctx.assert(detail.length > 0, '用量入口标签为空')
      return detail === '余额' ? '余额入口可见，未读取账户数值' : '用量入口可见，数值已隐藏'
    },
  },
  {
    id: 'settings.no-tiny-targets',
    group: 'settings',
    surface: 'chat',
    title: '设置页没有小于 30px 的可点控件',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openSettings(page)
      const tiny = await page.evaluate(() => {
        const found = []
        for (const el of document.querySelectorAll('button,[role="button"],[role="switch"],a')) {
          const rect = el.getBoundingClientRect()
          const after = getComputedStyle(el, '::after')
          const padded = after !== null && after.content !== 'none' && after.content !== '' && (after.inset ?? '') !== '' && after.inset !== 'auto'
          if (padded) continue
          if (rect.height > 0 && (rect.height < 30 || rect.width < 30)) {
            found.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 12)}`)
          }
        }
        return found
      })
      ctx.equals(tiny.length, 0, `过小控件：${tiny.join(' / ') || '无'}`)
      return '0 个'
    },
  },
  {
    // 真机清单第 5 项在设置页的那一半（聊天页是 entry.touch-targets-40，抽屉是 roster 那条）。
    id: 'settings.touch-targets-40',
    group: 'settings',
    surface: 'chat',
    title: '设置页可点区 ≥40px（含 ::after 扩展）',
    async run(ctx, { page }) {
      await ctx.waitForChatRows(page)
      await openSettings(page)
      const bad = await page.evaluate(() => {
        const out = []
        for (const el of document.querySelectorAll('button,[role="button"],[role="switch"],a')) {
          const rect = el.getBoundingClientRect()
          if (rect.height === 0) continue
          const after = getComputedStyle(el, '::after')
          const padded = after !== null && after.content !== 'none' && after.content !== '' && (after.inset ?? '') !== '' && after.inset !== 'auto'
          if (padded) continue
          if (rect.width >= 40 && rect.height >= 40) continue
          if (rect.width >= 200 && rect.height >= 34) continue
          out.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 14)}`)
        }
        return out.slice(0, 6)
      })
      ctx.equals(bad.length, 0, `可点区不足：${bad.join(' / ') || '无'}`)
      return '0 个'
    },
  },
]
