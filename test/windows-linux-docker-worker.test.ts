import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { it } from 'node:test'
import { inspectWindowsLinuxDockerWorkerPrerequisites, executeWindowsLinuxDockerTestRequest } from '../src/execution/windows-linux-docker-worker.js'
import { bridgeSha256, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL } from '../src/execution/windows-linux-docker-bridge.js'
import type { WindowsLinuxDockerAccessContract } from '../src/execution/windows-linux-docker-bridge.js'
import type { DockerCliResult } from '../src/execution/types.js'

const imageId = 'sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413'
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const response = (stdout: string, exitCode = 0, stderr = ''): DockerCliResult => ({ stdout, stderr, exitCode,
  stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr), stdoutTruncated: false,
  stderrTruncated: false, timedOut: false, durationMs: 0 })

it('operator preflight uses only context/version/info/image readbacks and binds later calls to the observed socket', async () => {
  const calls: string[][] = []
  const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'SUDO_DOCKER_TEST_ONLY', runner: async args => {
    calls.push([...args])
    const command = args[0] === '--host' ? args.slice(2) : args
    if (command[0] === 'context') return response(JSON.stringify('unix:///var/run/docker.sock'))
    assert.deepEqual(args.slice(0, 2), ['--host', 'unix:///var/run/docker.sock'])
    if (command[0] === 'version') return response(JSON.stringify({ Os: 'linux' }))
    if (command[0] === 'info') return response(JSON.stringify(['name=seccomp,profile=builtin']))
    assert.deepEqual(command, ['image', 'inspect', imageId])
    return response(JSON.stringify([{ Id: imageId, Os: 'linux', Config: { Volumes: null } }]))
  } })
  assert.equal(result.status, 'PASS_TEST_ONLY_READONLY_PREREQUISITES')
  assert.equal(result.physicalTransport, 'INJECTED_TEST_ONLY')
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(result.liveEnabled, false)
  assert.equal(result.runtimeDependencyBinding, 'NOT_VERIFIED')
  assert.equal(result.matrixDaemonIdentity, 'NOT_VERIFIED')
  assert.deepEqual(calls.map(args => args[0] === '--host' ? args[2] : args[0]), ['context', 'version', 'info', 'image'])
})

it('preflight process identity reports only the actual current process observations without granting authority', async () => {
  const replies = [JSON.stringify('unix:///var/run/docker.sock'), JSON.stringify({ Os: 'linux' }),
    JSON.stringify(['name=seccomp,profile=builtin']), JSON.stringify([{ Id: imageId, Os: 'linux', Config: {} }])]
  const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'SUDO_DOCKER_TEST_ONLY',
    runner: async () => response(replies.shift()!) })
  assert.equal(result.status, 'PASS_TEST_ONLY_READONLY_PREREQUISITES')
  assert.deepEqual(result.processIdentity, { uid: process.getuid?.() ?? null, gid: process.getgid?.() ?? null,
    groups: process.getgroups?.() ?? [],
    pid: process.pid, ppid: process.ppid, stdinIsTTY: process.stdin.isTTY === true })
  if (process.platform === 'win32') { assert.equal(result.processIdentity.uid, null); assert.equal(result.processIdentity.gid, null) }
  assert.equal(result.nodeVersion, process.version)
  assert.equal(result.platform, process.platform)
  assert.equal(result.physicalTransport, 'INJECTED_TEST_ONLY')
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(result.liveEnabled, false)
  assert.equal(result.runtimeDependencyBinding, 'NOT_VERIFIED')
})

const accessContract: WindowsLinuxDockerAccessContract = { protocol: 'causetrail-linux-docker-access-v1',
  linuxUser: 'zrj', uid: 1000, gid: 1000, requiredGroups: [986], endpoint: 'unix:///var/run/docker.sock',
  daemonId: 'SYNTHETIC_DAEMON', daemonVersion: '29.9.3', architecture: 'amd64', imageId,
  dockerCliSha256: 'f'.repeat(64), runtimeDependencies: [] }
const testIdentity = { uid: 1000, gid: 1000, groups: [986, 1000], pid: 10, ppid: 9, stdinIsTTY: false }

it('bound USER_SOCKET checks actual identity and exact daemon/version/image without sudo or authority promotion', async () => {
  const calls: string[][] = []
  const replies = [JSON.stringify(accessContract.endpoint), JSON.stringify({ Os: 'linux', Version: '29.9.3', Arch: 'amd64' }),
    JSON.stringify({ ID: accessContract.daemonId, SecurityOptions: ['name=seccomp,profile=builtin'] }),
    JSON.stringify([{ Id: imageId, Os: 'linux', Config: {} }])]
  const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'USER_SOCKET', accessContract,
    testIdentity, runner: async args => { calls.push([...args]); return response(replies.shift()!) } })
  assert.equal(result.status, 'PASS_TEST_ONLY_READONLY_PREREQUISITES')
  assert.deepEqual(result.processIdentity.groups, [986, 1000])
  assert.equal(result.checks.length, 4)
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(result.runtimeDependencyBinding, 'NOT_VERIFIED')
  assert.ok(result.accessContractDigest)
  assert.deepEqual(calls[2], ['--host', accessContract.endpoint, 'info', '--format', '{{json .}}'])
  assert.equal(calls.flat().some(arg => ['sudo', 'create', 'start', 'rm'].includes(arg)), false)
})

it('bound access rejects wrong UID, missing effective group, TTY, or sudo mode before any Docker call', async () => {
  let calls = 0
  for (const badIdentity of [{ ...testIdentity, uid: 0 }, { ...testIdentity, groups: [1000] }, { ...testIdentity, stdinIsTTY: true }]) {
    const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'USER_SOCKET', accessContract,
      testIdentity: badIdentity, runner: async () => { calls++; return response('') } })
    assert.equal(result.status, 'FAILED_TEST_ONLY_READONLY_PREREQUISITES')
    assert.ok('errorCode' in result)
    assert.equal(result.errorCode, 'BRIDGE_WORKER_IDENTITY_REJECTED')
  }
  const wrongMode = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'SUDO_DOCKER_TEST_ONLY', accessContract,
    testIdentity, runner: async () => { calls++; return response('') } })
  assert.ok('errorCode' in wrongMode)
  assert.equal(wrongMode.errorCode, 'BRIDGE_USER_SOCKET_CONTRACT_REQUIRED')
  assert.equal(calls, 0)
})

it('bound access rejects endpoint, version and daemon identity drift before image readback', async () => {
  for (const kind of ['endpoint', 'version', 'daemon']) {
    const calls: string[][] = []
    const replies = [JSON.stringify(kind === 'endpoint' ? 'unix:///run/another.sock' : accessContract.endpoint),
      JSON.stringify({ Os: 'linux', Version: kind === 'version' ? '29.9.2' : '29.9.3', Arch: 'amd64' }),
      JSON.stringify({ ID: kind === 'daemon' ? 'OTHER_DAEMON' : accessContract.daemonId, SecurityOptions: ['name=seccomp,profile=builtin'] })]
    const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'USER_SOCKET', accessContract,
      testIdentity, runner: async args => { calls.push([...args]); return response(replies.shift()!) } })
    assert.equal(result.status, 'FAILED_TEST_ONLY_READONLY_PREREQUISITES')
    assert.equal(calls.length, kind === 'endpoint' ? 1 : kind === 'version' ? 2 : 3)
    assert.equal(calls.flat().includes('image'), false)
  }
})

it('bound execution refuses before workspace reconstruction/create when direct-socket authentication fails', async () => {
  const calls: string[][] = []
  await assert.rejects(executeWindowsLinuxDockerTestRequest({ protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
    scope: 'TEST_ONLY', deploymentDigest: 'a'.repeat(64), requestId: 'blocked-request', taskId: 'blocked-task',
    runId: 'blocked-run', imageId, command: '/usr/local/bin/node', args: ['hello.mjs'], timeoutMs: 1000,
    maxOutputBytes: 4096, environment: {}, files: [{ path: 'hello.mjs', content: 'export const x=1\n',
      sha256: bridgeSha256('export const x=1\n') }] }, { dockerAccess: 'USER_SOCKET', accessContract, testIdentity,
    runner: async args => { calls.push([...args]); return response('', 1,
      'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock\n') },
    onReady: async () => { throw new Error('UNEXPECTED_READY') } }), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'BRIDGE_ACCESS_PREREQUISITES_REJECTED')
    const cause = error.cause as { firstCliFailure: { observedFirstError: string; exitCode: number } }
    assert.equal(cause.firstCliFailure.exitCode, 1)
    assert.equal(cause.firstCliFailure.observedFirstError,
      'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock')
    return true
  })
  assert.equal(calls.length, 1)
  assert.equal(calls.flat().some(arg => ['create', 'start', 'rm'].includes(arg)), false)
})

it('readonly Docker stderr is a CLI failure even with exit zero and never becomes a WSL warning exception', async () => {
  let calls = 0
  const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'USER_SOCKET', accessContract,
    testIdentity, runner: async () => { calls++; return response(JSON.stringify(accessContract.endpoint), 0, 'SYNTHETIC_CLI_WARNING\n') } })
  assert.equal(result.status, 'FAILED_TEST_ONLY_READONLY_PREREQUISITES')
  assert.ok('firstCliFailure' in result)
  assert.equal(result.firstCliFailure?.exitCode, 0)
  assert.equal(result.firstCliFailure?.stderrBytes, Buffer.byteLength('SYNTHETIC_CLI_WARNING\n'))
  assert.equal(result.firstCliFailure?.observedFirstError, undefined)
  assert.equal(calls, 1)
})

it('context refusal stops before all later commands and retains the exact known safe sudo first error', async () => {
  for (const firstLine of ['sudo: a password is required', 'sudo: interactive authentication is required']) {
    const calls: string[][] = [], stderr = firstLine + '\n'
    const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: 'SUDO_DOCKER_TEST_ONLY', runner: async args => {
      calls.push([...args]); return response('', 1, stderr)
    } })
    assert.equal(result.status, 'FAILED_TEST_ONLY_READONLY_PREREQUISITES')
    assert.ok('firstCliFailure' in result)
    assert.equal(result.errorCode, 'BRIDGE_READONLY_DOCKER_COMMAND_REJECTED')
    assert.equal(result.firstCliFailure?.observedFirstError, firstLine)
    assert.equal(result.firstCliFailure?.stderrTextSha256, sha(stderr))
    assert.equal(result.firstCliFailure?.stderrBytes, Buffer.byteLength(stderr))
    assert.equal(result.firstCliFailure?.exitCode, 1)
    assert.equal(result.checks.length, 1)
    assert.deepEqual(calls, [['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}']])
    assert.equal(calls.some(args => args.some(arg => ['create', 'start', 'cp', 'rm'].includes(arg))), false)
  }
})

it('execution receipts preserve the first CLI failure and keep unknown stderr text out of diagnostics', async () => {
  const stderr = 'SYNTHETIC_UNREVIEWED_PRIVATE_DETAIL\n'
  const result = await executeWindowsLinuxDockerTestRequest({ protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
    scope: 'TEST_ONLY', deploymentDigest: 'a'.repeat(64), requestId: 'worker-failure-request', taskId: 'worker-task',
    runId: 'worker-run', imageId, command: '/usr/local/bin/node', args: ['hello.mjs'], timeoutMs: 1000,
    maxOutputBytes: 4096, environment: {}, files: [{ path: 'hello.mjs', content: 'export const x=1\n',
      sha256: bridgeSha256('export const x=1\n') }] }, { runner: async () => response('', 1, stderr),
    onReady: async () => { throw new Error('UNEXPECTED_READY') } })
  assert.ok(result.errorCode)
  const diagnostic = JSON.parse(result.diagnostic!)
  assert.equal(diagnostic.firstDockerCliFailure.operation, 'context')
  assert.equal(diagnostic.firstDockerCliFailure.stderrTextSha256, sha(stderr))
  assert.equal(diagnostic.firstDockerCliFailure.observedFirstError, undefined)
  assert.equal(result.diagnostic!.includes('SYNTHETIC_UNREVIEWED_PRIVATE_DETAIL'), false)
  assert.equal(JSON.parse(diagnostic.primaryDiagnostic).stage, 'CONTEXT_READBACK')
  assert.equal(result.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
  assert.equal(result.windowsLinuxBridge.containerCleanup, 'not_required')
  await assert.rejects(lstat(result.windowsLinuxBridge.privateWorkspace), { code: 'ENOENT' })
})
