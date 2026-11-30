import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getWindowsLinuxDockerWorkerArguments } from '../src/execution/windows-linux-docker-bridge.js'
import { sha } from '../src/multi-agent/current-user-authority.js'

const root = process.argv[2]
if (!root || !path.isAbsolute(root) || process.argv.length !== 3) throw new Error('PROBE_OUTPUT_REQUIRED')
const deployment = JSON.parse(readFileSync(path.join(root, 'WORKER_DEPLOYMENT.json'), 'utf8'))
const captured = spawnSync('C:\\Windows\\System32\\wsl.exe', getWindowsLinuxDockerWorkerArguments(deployment, true), {
  windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], input: '', timeout: 60000, maxBuffer: 1048576,
  env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, WSLENV: '' },
})
for (const [name, bytes] of [['backend.stdout.raw.log', captured.stdout ?? Buffer.alloc(0)], ['backend.stderr.raw.log', captured.stderr ?? Buffer.alloc(0)]] as const) {
  writeFileSync(path.join(root, name), bytes, { flag: 'wx' })
}
let receipt: unknown
try { receipt = JSON.parse(captured.stdout.toString('utf8')) } catch { receipt = null }
const report = { scope: 'READ_ONLY_REAL_WSL_DOCKER_PREREQUISITES_ONLY', at: new Date().toISOString(),
  status: captured.status === 0 && !captured.error && !captured.signal && captured.stderr.length === 0 ? 'PASS_TEST_ONLY' : 'BLOCKED',
  exitCode: captured.status, signal: captured.signal, error: captured.error?.name ?? null, receipt,
  stdoutSha256: sha(captured.stdout ?? Buffer.alloc(0)), stderrSha256: sha(captured.stderr ?? Buffer.alloc(0)),
  containersCreated: 0, modelsCalled: 0, systemChanges: 0 }
writeFileSync(path.join(root, 'BACKEND_READONLY.json'), JSON.stringify(report, null, 2), { flag: 'wx' })
console.log(JSON.stringify(report))
if (report.status !== 'PASS_TEST_ONLY') process.exitCode = 1
