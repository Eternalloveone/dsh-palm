import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/verify.mjs', import.meta.url))
async function verify(args: string[], env: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'palm-gate-'))
  try {
    const report = join(dir, 'status.json')
    const child = spawn(process.execPath, [script, ...args, '--report', report], {
      windowsHide: true, env: { ...process.env, PALM_PAIR: '', PALM_PLAYWRIGHT: '', ...env },
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += String(data) })
    const code = await new Promise(resolve => child.once('close', resolve))
    const result = await readFile(report, 'utf8').then(text => JSON.parse(text), () => undefined)
    return { code, output, result }
  } finally { await rm(dir, { force: true, recursive: true }) }
}

describe('本地发布门禁', () => {
  it('非严格模式不会把缺配对的五层写进已通过数', async () => {
    const { code, result, output } = await verify(['--only', 'render,stress,acceptance,perf,visual'])
    expect(code).toBe(0)
    expect(result.checks.map((row: { status: string }) => row.status)).toEqual(Array(5).fill('skip'))
    expect(output).not.toContain('PASS - 5/5')
  })

  it('严格模式缺设备时阻断，逐项列出原因', async () => {
    const { code, result } = await verify(['--strict', '--only', 'render,stress,acceptance,perf,visual', '--no-fail-fast'])
    expect(code).toBe(1)
    expect(result).toMatchObject({ ok: false, context: { strict: true } })
    expect(result.checks).toHaveLength(5)
    for (const check of result.checks) expect(check).toMatchObject({ status: 'skip', detail: expect.stringContaining('PALM_PAIR') })
  })

  it('严格模式阻断没有加载真实浏览器的生产包测试', async () => {
    const { code, result } = await verify(['--only', 'browser', '--strict'])
    expect(code).toBe(1)
    expect(result.checks[0]).toMatchObject({ status: 'skip', detail: expect.stringContaining('PALM_PLAYWRIGHT') })
  })

  it('无法访问宿主或使用失效配对时不得标记为通过，报告中不记录凭据', async () => {
    const server = createServer((req, res) => {
      res.writeHead(req.url === '/m/' ? 200 : 401)
      res.end('no')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('listen failed')
    const env = { PALM_PAIR: 'fixture-never-log-device-id', PALM_BASE: 'http://127.0.0.1:' + address.port }
    try {
      const invalid = await verify(['--only', 'render', '--strict'], env)
      expect(invalid.code).toBe(1)
      expect(invalid.result.checks[0]).toMatchObject({ status: 'skip', detail: expect.stringMatching(/配对|pair/i) })
      expect(JSON.stringify(invalid)).not.toContain(env.PALM_PAIR)
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
    const down = await verify(['--strict', '--only', 'render'], env)
    expect(down.code).toBe(1)
    expect(down.result.checks[0]).toMatchObject({ status: 'skip', detail: expect.stringMatching(/宿主|host/i) })
  }, 20_000)

  it('不允许裁剪严格发布流程或忽略未知参数', async () => {
    expect((await verify(['--strict', '--profile', 'release', '--only', 'perf'])).code).toBe(2)
    expect((await verify(['--strcit', '--only', 'perf'])).code).toBe(2)
  })
})
