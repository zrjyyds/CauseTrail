import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import dgram from 'node:dgram'
import { syncBuiltinESMExports } from 'node:module'
let denied = 0
const deny = () => { denied++; throw new Error('CODING_V2_OFFLINE_NETWORK_DENIED') }
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const local = typeof first === 'string' ? first : first?.path
  const prefix = String.fromCharCode(92, 92, 63, 92) + 'pipe' + String.fromCharCode(92)
  if (typeof local === 'string' && local.startsWith(prefix) && local.includes('tsx') && local.endsWith('.pipe')) return connect.apply(this, args)
  return deny()
}
tls.connect = deny
for (const owner of [http, https]) for (const name of ['request', 'get']) owner[name] = deny
dgram.createSocket = deny
for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(owner)) if (typeof owner[name] === 'function' && /^(lookup|resolve|reverse)/.test(name)) owner[name] = deny
}
const nativeFetch = globalThis.fetch
globalThis.fetch = (url, init) => init?.dispatcher ? nativeFetch(url, init) : deny()
syncBuiltinESMExports()
process.on('exit', () => {
  if (denied) { console.error('CODING_V2_OFFLINE_NETWORK_DENIED_COUNT=' + denied); process.exitCode = 1 }
})
