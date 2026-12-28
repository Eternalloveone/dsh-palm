/**
 * Exercise Palm's wire contracts at both ends of the adapter. The SDK's old
 * apiproxy dist is gone, so these must run even on a standalone npm install.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOOPBACK_ONLY_METHODS, REMOTE_API_PATHS } from '../src/remote-methods.ts'
import {
  RpcId, muxFrameSchema, serverRequestSchema,
  type ClientRequest, type MuxFrame, type ServerRequest, type SessionEvent,
} from '../src/api-proxy-types.ts'
import { wrap } from '../src/mobile/api/wrap.ts'
import { callUnary, resetRpcIO, setRpcIO } from '../src/mobile/platform/rpc.ts'
import { MuxClient, type EventSourceLike } from '../src/mobile/stream/mux.ts'

describe('remote and mobile RPC contracts', () => {
  afterEach(resetRpcIO)

  it('the loopback-only method set is the pinned host-configuration surface', () => {
    // 0.1.5-rc.1 removed the SDK's PRIVILEGED_METHODS export; dsh-palm's
    // adapter keeps the old loopback-only stance for the configuration plane.
    expect([...LOOPBACK_ONLY_METHODS].sort()).toEqual([
      'agentPreset.copy',
      'agentPreset.openDocument',
      'agentPreset.read',
      'agentPreset.remove',
      'credentials.describe',
      'credentials.set',
      'credentials.unset',
      'host.openPath',
      'host.pickDirectory',
      'llm.discoverModels',
      'settings.describe',
      'settings.mutate',
      'settings.openDocument',
      'settings.replace',
      'settings.update',
    ])
  })

  it('the browser event streams still live at /api/events.{mux,host}', () => {
    // The remote channel keeps the legacy /remote/api/events.{mux,host} paths
    // (the adapter mirrors the old apiProxy surface), independent of the
    // 0.1.5-rc.1 SDK's own transport paths.
    expect(REMOTE_API_PATHS.mux).toBe('/remote/api/events.mux')
    expect(REMOTE_API_PATHS.host).toBe('/remote/api/events.host')
  })

  it('posts a client-request that can read the host server-response', async () => {
    const value = { items: ['hit'] }
    const payload = { query: 'needle' }
    const transport = vi.fn(async (_url: string, options: RequestInit) => {
      const request: ClientRequest = JSON.parse(String(options.body))
      return Response.json(wrap(request.rpcId, { result: { ok: true, value } }))
    })
    setRpcIO({ fetch: transport })
    await expect(callUnary('session.search', payload)).resolves.toEqual(value)
    expect(transport).toHaveBeenCalledOnce()
    const [url, options] = transport.mock.calls[0]
    expect(url).toBe('/m/api/session.search')
    expect(options.method).toBe('POST')
    expect(JSON.parse(String(options.body))).toEqual({
      type: 'client-request', rpcId: expect.stringMatching(/.+/), method: 'session.search', payload,
    })
  })

  it('rejects a response intended for a different RPC', async () => {
    setRpcIO({ fetch: async () => Response.json(wrap('unrelated', { result: { ok: true, value: [] } })) })
    await expect(callUnary('session.list', {})).rejects.toThrow('response envelope mismatch')
  })
})

describe('mux SSE frame contracts', () => {
  const event: SessionEvent = { type: 'extension/custom', seq: 1, time: 12, data: ['extra', { nested: true }] }
  const frame: MuxFrame = { type: 'session/event', sessionId: 's', event }
  const envelope: ServerRequest = { type: 'server-request', rpcId: RpcId('r'), method: 'events.mux', payload: frame }

  it('accepts the queue and event discriminants, excluding unknown frames', () => {
    const queue: MuxFrame = { type: 'session/queue', sessionId: 's', items: [] }
    expect(muxFrameSchema.parse(queue)).toEqual(queue)
    expect(muxFrameSchema.parse(frame)).toEqual(frame)
    expect(muxFrameSchema.safeParse({ type: 'unknown/frame' }).success).toBe(false)
  })

  it('preserves extension events and opaque data through both host schemas', () => {
    const wire = serverRequestSchema.parse(JSON.parse(JSON.stringify(envelope)))
    expect(muxFrameSchema.parse(wire.payload)).toEqual({ type: 'session/event', sessionId: 's', event })
  })

  it('requires the server-request type, rpcId and method', () => {
    for (const invalid of [{ type: 'client-request' }, { rpcId: 1 }, { method: null }]) {
      expect(serverRequestSchema.safeParse({ ...envelope, ...invalid }).success).toBe(false)
    }
  })

  // Feed the actual browser client via its EventSource seam. The host route's
  // live and replayed envelopes are exercised in mobile-api.spec.ts.
  function receive(...messages: unknown[]) {
    const source: EventSourceLike = { onmessage: null, onerror: null, close() {} }
    const sourceFactory = vi.fn(() => source)
    const client = new MuxClient(undefined, { sourceFactory, runningProbe: async () => [] })
    const received = vi.fn()
    client.onFrame(received)
    try {
      client.start()
      expect(sourceFactory).toHaveBeenCalledWith('/m/api/events.mux')
      for (const message of messages) source.onmessage?.({ data: JSON.stringify(message) })
      return received.mock.calls
    } finally {
      client.stop()
    }
  }

  it('passes the frame and correlation id to the mobile listener', () => {
    expect(receive(envelope)).toEqual([[frame, 'r']])
  })

  it('ignores bare frames and malformed envelopes without losing the next valid event', () => {
    expect(receive(frame, { ...envelope, rpcId: null }, { ...envelope, payload: { type: 'unknown/frame' } },
      { ...envelope, payload: { type: 'session/event', sessionId: 's' } }, envelope)).toEqual([[frame, 'r']])
  })
})
