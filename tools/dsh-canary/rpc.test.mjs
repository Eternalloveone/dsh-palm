import { test } from 'node:test'
import assert from 'node:assert/strict'
import { base, withCanary } from './rpc.mjs'

test('a stale connection during cleanup retries only the temporary revocation', async t => {
  let revokes = 0
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    requests.push(path)
    if (path === '/api/pair/issue') return Response.json({ token: 'issued', publicBaseUrl: base })
    if (path === '/api/pair/accept') return Response.json({ deviceId: 'temporary-device' })
    assert.equal(path, '/api/pair/revoke')
    assert.equal(JSON.parse(init.body).deviceId, 'temporary-device')
    if (++revokes === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) })
    return Response.json({ ok: false, code: 'unknown-device' }, { status: 404 })
  })
  await assert.rejects(withCanary(async () => { throw new Error('failed run') }), /failed run/)
  assert.deepEqual(requests, ['/api/pair/issue', '/api/pair/accept', '/api/pair/revoke', '/api/pair/revoke'])
})
