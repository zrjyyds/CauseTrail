import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeSha256, getWindowsLinuxDockerWorkerArguments, inspectWindowsLinuxDockerWorkerDeployment,
  type WindowsLinuxDockerWorkerDeployment } from '../../src/execution/windows-linux-docker-bridge.js'
import { sha256Canonical } from '../../src/integration/supervisor-contract-v1/semantics.js'

type Capture = Readonly<{ status: number | null; signal: string | null; error?: Error; stdout: Buffer; stderr: Buffer }>
const sid = 'S-1-5-21-4275230604-61085315-700931950-1001'
const safeErrors = new Set(['permission denied while trying to connect to the docker API at unix:///var/run/docker.sock'])

/** Validates a physical operator readback, never installation or Run authority. */
export function inspectUserSocketWorkerReadback(deployment: WindowsLinuxDockerWorkerDeployment, captured: Capture) {
  inspectWindowsLinuxDockerWorkerDeployment(deployment)
  const contract = deployment.accessContract
  if (!contract || deployment.dockerAccess !== 'USER_SOCKET') throw new Error('USER_SOCKET_BOUND_DEPLOYMENT_REQUIRED')
  let receipt: Record<string, any> | undefined
  try { receipt = JSON.parse(captured.stdout.toString('utf8')) } catch { /* Raw bytes remain independent evidence. */ }
  const identity = receipt?.processIdentity
  const accepted = captured.status === 0 && !captured.signal && !captured.error && captured.stderr.length === 0
    && receipt?.protocol === 'causetrail-windows-linux-docker-readonly-preflight-v1'
    && receipt?.status === 'PASS_TEST_ONLY_READONLY_PREREQUISITES'
    && receipt?.scope === 'TEST_ONLY' && receipt?.formalAcceptance === 'NOT_VERIFIED' && receipt?.liveEnabled === false
    && receipt?.physicalTransport === 'WSL_REAL_TEST_ONLY' && receipt?.dockerAccess === 'USER_SOCKET'
    && receipt?.deploymentDigest === sha256Canonical(deployment)
    && receipt?.accessContractDigest === sha256Canonical(contract)
    && identity?.uid === contract.uid && identity?.gid === contract.gid && identity?.stdinIsTTY === false
    && Array.isArray(identity.groups) && contract.requiredGroups.every(group => identity.groups.includes(group))
    && receipt?.platform === 'linux' && receipt?.endpoint === contract.endpoint && receipt?.imageId === contract.imageId
  const failure = receipt?.firstCliFailure
  return { status: accepted ? 'PASS_READONLY_USER_SOCKET_WORKER' : 'STOP_NO_CONTAINER_AUTHORIZED',
    scope: 'TEST_ONLY_OPERATOR_READBACK', deploymentDigest: sha256Canonical(deployment),
    exitCode: captured.status, signal: captured.signal, spawnError: captured.error?.name ?? null,
    stdoutBytes: captured.stdout.length, stderrBytes: captured.stderr.length,
    stdoutSha256: bridgeSha256(captured.stdout), stderrSha256: bridgeSha256(captured.stderr),
    firstUnderlyingError: captured.stderr.length ? 'UNTRUSTED_WSL_OR_WORKER_STDERR_SEE_RAW_EVIDENCE'
      : safeErrors.has(failure?.observedFirstError) ? failure.observedFirstError : (accepted ? null : 'WORKER_READBACK_REJECTED'),
    receipt: receipt?.protocol === 'causetrail-windows-linux-docker-readonly-preflight-v1' ? receipt : null,
    containersCreated: 0, formalAcceptance: 'NOT_VERIFIED', liveEnabled: false }
}

function main() {
  const [consent, deploymentFile, evidenceDirectory] = process.argv.slice(2)
  assert.equal(consent, '--execute-after-new-approval')
  assert.equal(process.argv.length, 5)
  assert.equal(process.platform, 'win32')
  const identity = execFileSync('C:\\Windows\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  assert.ok(identity.includes('"' + sid + '"'), 'SID1001_REQUIRED')
  const elevated = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'], { encoding: 'utf8' })
  assert.equal(elevated.trim(), 'False', 'NON_ELEVATED_REQUIRED')
  const info = lstatSync(deploymentFile)
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size < 32768)
  assert.equal(realpathSync(deploymentFile), deploymentFile)
  const deployment = JSON.parse(readFileSync(deploymentFile, 'utf8').replace(/^\uFEFF/, '')) as WindowsLinuxDockerWorkerDeployment
  inspectWindowsLinuxDockerWorkerDeployment(deployment)
  assert.equal(deployment.distribution, 'Ubuntu')
  assert.equal(deployment.dockerAccess, 'USER_SOCKET')
  assert.ok(deployment.accessContract)
  const argv = getWindowsLinuxDockerWorkerArguments(deployment, true)
  mkdirSync(evidenceDirectory, { recursive: false })
  const result = spawnSync('C:\\Windows\\System32\\wsl.exe', argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    input: '', timeout: 40000, maxBuffer: 262144, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, WSLENV: '' } })
  const captured = { ...result, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr ?? Buffer.alloc(0) }
  writeFileSync(path.join(evidenceDirectory, 'WORKER_STDOUT.raw'), captured.stdout, { flag: 'wx' })
  writeFileSync(path.join(evidenceDirectory, 'WORKER_STDERR.raw'), captured.stderr, { flag: 'wx' })
  const report = { ...inspectUserSocketWorkerReadback(deployment, captured), windowsSid: sid, argv }
  const output = path.join(evidenceDirectory, 'READONLY_PREFLIGHT.json')
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify({ status: report.status, firstUnderlyingError: report.firstUnderlyingError,
    exitCode: report.exitCode, evidence: output }))
  if (report.status !== 'PASS_READONLY_USER_SOCKET_WORKER') process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
