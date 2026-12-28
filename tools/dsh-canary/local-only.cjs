// Preloaded only in the synthetic DSH test child. Do not let an accidental
// default provider or a background check reach an external TCP destination.
const { Socket } = require('node:net')
const connect = Socket.prototype.connect
const allowed = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'])
Socket.prototype.connect = function (...args) {
  const [target, second] = Array.isArray(args[0]) ? args[0] : args
  const host = typeof target === 'object' ? target?.host : typeof second === 'string' ? second : undefined
  if (host && !allowed.has(host)) throw new Error('Only loopback is available to this test')
  return connect.apply(this, args)
}
