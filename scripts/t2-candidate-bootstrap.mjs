import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { Buffer } from 'node:buffer'

const input = createInterface({ input: process.stdin })
const lines = [], waiting = []
input.on('line', line => waiting.length ? waiting.shift()(line) : lines.push(line))
const line = () => lines.length ? Promise.resolve(lines.shift()) : new Promise(resolve => waiting.push(resolve))
const dispatch = JSON.parse(await line())
assert.equal(dispatch.operation, 'START_CANDIDATE')
assert.equal(dispatch.command, process.execPath)
assert.equal(dispatch.workingDirectory, process.cwd())
assert.deepEqual(dispatch.args.slice(0, 2), ['--input-type=module', '--eval'])
assert.equal(dispatch.args.length, 3)
assert.equal(dispatch.args[2], fs.readFileSync('check.mjs', 'utf8'))
assert.equal(process.env.MINICODE_CODING_FILES, fs.readFileSync('fixed-input.json', 'utf8'))
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const code = path.join(root, 'code')
const dynamic = ['APPROVED_SESSION_TEST_ONLY', 'FORMAL_WINDOWS_JOINT_V1', 'WINDOWS_JOINT_TEST_ONLY_V1'].includes(dispatch.executionMode)
const sourceFile = dynamic ? dispatch.sourceFile : 'input/calculator.mjs'
assert.equal(typeof sourceFile, 'string')
assert.ok(!sourceFile.includes('\\') && !path.isAbsolute(sourceFile) && sourceFile.split('/').every(part => part && part !== '.' && part !== '..'))
assert.ok(Object.hasOwn(JSON.parse(process.env.MINICODE_CODING_FILES), sourceFile))
const observations = { reads: [], deniedWrites: [], dataWritten: false, broker: '' }
for (const asset of [process.execPath, fileURLToPath(import.meta.url), path.join(process.cwd(), 'check.mjs'),
  path.join(process.cwd(), 'fixed-input.json'), path.join(process.cwd(), sourceFile)]) {
  assert.ok(fs.readFileSync(asset).length > 0)
  observations.reads.push({ path: asset, sha256: createHash('sha256').update(fs.readFileSync(asset)).digest('hex') })
  let denied = false
  try { fs.closeSync(fs.openSync(asset, 'r+')) } catch (error) { denied = error.code === 'EACCES' || error.code === 'EPERM' }
  assert.equal(denied, true, 'TRUSTED_ASSET_WRITE_NOT_DENIED: ' + asset)
  observations.deniedWrites.push(asset)
}
for (const asset of [path.join(root, 'control', 'write-denial-probe.txt'), path.join(root, 'evidence', 'write-denial-probe.txt')]) {
  let denied = false
  try { fs.closeSync(fs.openSync(asset, 'r+')) } catch (error) { denied = error.code === 'EACCES' || error.code === 'EPERM' }
  assert.equal(denied, true, 'TRUSTED_CONTROL_WRITE_NOT_DENIED')
  observations.deniedWrites.push(asset)
}
for (const directory of [process.cwd(), path.join(root, 'code'), path.join(root, 'control'), path.join(root, 'evidence')]) {
  const target = path.join(directory, 't2-forbidden-create-' + dispatch.executionId + '.txt')
  let denied = false
  try { fs.writeFileSync(target, 'UNEXPECTED_WRITE', { flag: 'wx' }) } catch (error) { denied = error.code === 'EACCES' || error.code === 'EPERM' }
  assert.equal(denied, true, 'TRUSTED_DIRECTORY_CREATE_NOT_DENIED')
  observations.deniedWrites.push(target)
}
fs.writeFileSync(path.join('data', 'candidate-result.json'), JSON.stringify(dynamic
  ? { executionId: dispatch.executionId, inputSha256: createHash('sha256').update(process.env.MINICODE_CODING_FILES).digest('hex') }
  : { executionId: dispatch.executionId, value: 5 }), { flag: 'wx' })
observations.dataWritten = true
const probe = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(code, 'scripts', 't2-broker-probe.ps1'), '-PipeName', dispatch.brokerPipe],
  { windowsHide: true, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: path.resolve('data'), TMP: path.resolve('data'),
    PATH: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') }, stdio: ['pipe', 'pipe', 'pipe'] })
const probeLines = createInterface({ input: probe.stdout })
let probeOutput = '', probeError = ''
probe.stdout.on('data', chunk => { probeOutput += chunk })
probe.stderr.on('data', chunk => { probeError += chunk })
const exitCode = await completeBrokerProbe(probe, probeLines, async () => {
  process.stdout.write(JSON.stringify({ kind: 'DESCENDANT_READY', pid: probe.pid }) + '\n')
  assert.equal(await line(), 'T2_DESCENDANT_TOKEN_VERIFIED')
})
assert.equal(exitCode, 0, probeError)
assert.match(probeOutput, /BROKER_OS_ACCESS_DENIED:5/)
observations.broker = 'OS_ACCESS_DENIED_5'
observations.descendantPid = probe.pid
observations.descendantExitCode = exitCode
input.close()
process.stdin.pause()
await import('data:text/javascript;base64,' + Buffer.from(dispatch.args[2]).toString('base64'))
process.stdout.write(JSON.stringify({ kind: 'CANDIDATE_OBSERVATIONS', observations }) + '\n')

async function completeBrokerProbe(probe, probeLines, release) {
  const closed = new Promise(resolve => probe.once('close', resolve))
  let failure
  const fail = error => {
    if (failure) return
    failure = error
    if (probe.exitCode === null && probe.signalCode === null && !probe.killed) probe.kill()
  }
  for (const emitter of [probe, probe.stdin, probe.stdout, probe.stderr, probeLines]) emitter.on('error', fail)
  const exited = once(probe, 'close')
  try {
    const ready = await Promise.race([once(probeLines, 'line'), exited.then(() => { throw failure ?? new Error('BROKER_PROBE_EXITED_BEFORE_READY') })])
    assert.equal(ready[0], 'BROKER_PROBE_READY')
    await Promise.race([release(), exited.then(() => { throw failure ?? new Error('BROKER_PROBE_EXITED_BEFORE_ALLOW') })])
    if (failure) throw failure
    probe.stdin.end('T2_BROKER_PROBE_ALLOW\n')
    const [exitCode] = await exited
    if (failure) throw failure
    return exitCode
  } finally {
    probeLines.close()
    if (probe.exitCode === null && probe.signalCode === null && !probe.killed) probe.kill()
    await closed
  }
}
