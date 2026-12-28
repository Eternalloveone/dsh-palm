import assert from 'node:assert/strict'

const port = Number(process.env.PALM_CANARY_PORT ?? 3099)
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Invalid PALM_CANARY_PORT')
export const base = 'http://127.0.0.1:' + port

async function post(path, payload, pair) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: {
      origin: base,
      connection: 'close',
      'content-type': 'application/json',
      ...(pair ? { cookie: 'dsh_pair=' + pair } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify(payload),
  })
  if (path === '/api/pair/revoke' && response.status === 404) {
    const missing = await response.json()
    if (missing.code === 'unknown-device') return { ok: true }
  }
  if (!response.ok) throw new Error(path + ' HTTP ' + response.status)
  return response.json()
}

/** 走真实的本机配对入口，结束时只撤销本次创建的设备。 */
export async function withCanary(run) {
  const issued = await post('/api/pair/issue', {})
  assert.ok(issued.token && issued.publicBaseUrl === base, '请先用 start.ps1 启动本机金丝雀')
  const { deviceId } = await post('/api/pair/accept', { token: issued.token })
  assert.ok(deviceId, '金丝雀配对失败')
  let count = 0
  try {
    await run(async (method, payload = {}) => {
      const rpcId = 'canary-' + String(++count)
      const { result } = await post('/m/api/' + method, { type: 'client-request', rpcId, method, payload }, deviceId)
      if (result?.ok !== true) throw new Error(method + ' 失败 ' + (result?.error?.code ?? 'invalid response'))
      console.log('OK', method)
      return result.value
    }, { base, deviceId })
  } finally {
    try {
      await post('/api/pair/revoke', { deviceId })
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error
      // A long browser run may outlive a keep-alive socket. Only revocation is idempotent.
      await post('/api/pair/revoke', { deviceId })
    }
    console.log('临时设备已撤销')
  }
  console.log(count + ' 项 RPC 检查通过')
}
