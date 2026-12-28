import assert from 'node:assert/strict'
import { withCanary } from './rpc.mjs'

await withCanary(async call => {
  await call('mobile.preferences')
  await call('mobile.runningSessions')
  await call('mobile.finishedRuns', { op: 'read' })
  await call('workspace.list')
  await call('session.list')
  const presets = await call('agentPreset.list')
  assert.ok(Array.isArray(presets.presets))
  const results = await call('session.search', { query: 'palm-canary' })
  assert.ok(Array.isArray(results.items))
  assert.equal(typeof results.hasMore, 'boolean')
})
