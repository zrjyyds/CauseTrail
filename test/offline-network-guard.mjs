import net from 'node:net'

const loopback = host => host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
let denied = 0
function rejectNetwork() {
  denied++
  throw new Error('DEFAULT_TEST_EXTERNAL_NETWORK_DENIED')
}
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
  if (!loopback(url.hostname)) rejectNetwork()
  return originalFetch(input, init)
}
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const options = typeof first === 'object' && first !== null ? first : undefined
  // Named pipes / Unix sockets and local MCP fixture servers are offline test IPC.
  const host = options?.host ?? (typeof args[1] === 'string' ? args[1] : 'localhost')
  if (!options?.path && !loopback(host)) rejectNetwork()
  return originalConnect.apply(this, args)
}
process.on('exit', () => {
  if (denied > 0) {
    console.error(`DEFAULT_TEST_EXTERNAL_NETWORK_ATTEMPTS_BLOCKED=${denied}`)
    process.exitCode = 1
  }
})
