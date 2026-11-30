import fs from 'node:fs'
import childProcess from 'node:child_process'
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import https from 'node:https'
import dgram from 'node:dgram'
import dns from 'node:dns'
import readline from 'node:readline'
import workers from 'node:worker_threads'
import Module, { isBuiltin, syncBuiltinESMExports } from 'node:module'
import process from 'node:process'

let denied = 0
const deny = () => { denied++; throw new Error('T2_INITIALIZATION_SIDE_EFFECT_DENIED') }
const load = Module._load
Module._load = function (request, ...args) {
  if (!isBuiltin(request)) return deny()
  return load.call(this, request, ...args)
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny
for (const owner of [net, tls]) for (const name of ['connect', 'createConnection', 'createServer']) if (name in owner) owner[name] = deny
net.Socket.prototype.connect = deny
net.Server.prototype.listen = deny
for (const owner of [http, https]) for (const name of ['request', 'get', 'createServer']) owner[name] = deny
dgram.createSocket = deny
for (const owner of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(owner)) if (typeof owner[name] === 'function' && /^(lookup|resolve|reverse)/.test(name)) owner[name] = deny
}
for (const name of ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'rename', 'copyFile', 'chmod', 'chown', 'symlink', 'link', 'truncate']) {
  for (const suffix of ['', 'Sync']) if (name + suffix in fs) fs[name + suffix] = deny
  if (name in fs.promises) fs.promises[name] = deny
}
for (const owner of [fs, fs.promises]) {
  for (const name of ['open', 'openSync']) {
    if (!(name in owner)) continue
    const original = owner[name]
    owner[name] = function (file, flags, ...args) {
      if (flags !== 'r' && flags !== 0) return deny()
      return original.call(this, file, flags, ...args)
    }
  }
}
fs.createWriteStream = deny
readline.createInterface = deny
workers.Worker = deny
globalThis.fetch = deny
process.kill = deny
syncBuiltinESMExports()
process.on('exit', () => {
  if (denied) { process.stderr.write('T2_INITIALIZATION_DENIED_COUNT=' + denied + '\n'); process.exitCode = 1 }
})
