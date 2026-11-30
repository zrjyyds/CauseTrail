import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { inspectUserSocketWorkerReadback } from '../scripts/causetrail-e2e/ReadOnly-Worker-Preflight.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import type { WindowsLinuxDockerWorkerDeployment } from '../src/execution/windows-linux-docker-bridge.js'

const hash = 'a'.repeat(64)
const deployment: WindowsLinuxDockerWorkerDeployment = { distribution: 'Ubuntu', nodePath: '/tmp/runtime/node', nodeSha256: hash,
  workerPath: '/tmp/runtime/worker.mjs', workerSha256: hash, dockerAccess: 'USER_SOCKET',
  accessContract: { protocol: 'causetrail-linux-docker-access-v1', linuxUser: 'zrj', uid: 1000, gid: 1000,
    requiredGroups: [986], endpoint: 'unix:///var/run/docker.sock', daemonId: 'offline-daemon', daemonVersion: '29.9.3',
    architecture: 'amd64', imageId: 'sha256:' + hash, dockerCliSha256: hash, runtimeDependencies: [] } }
const receipt = { protocol: 'causetrail-windows-linux-docker-readonly-preflight-v1',
  status: 'PASS_TEST_ONLY_READONLY_PREREQUISITES', scope: 'TEST_ONLY', formalAcceptance: 'NOT_VERIFIED', liveEnabled: false,
  physicalTransport: 'WSL_REAL_TEST_ONLY', dockerAccess: 'USER_SOCKET', platform: 'linux',
  deploymentDigest: sha256Canonical(deployment), accessContractDigest: sha256Canonical(deployment.accessContract),
  processIdentity: { uid: 1000, gid: 1000, stdinIsTTY: false, groups: [1000, 986] },
  endpoint: 'unix:///var/run/docker.sock', imageId: deployment.accessContract!.imageId }
const capture = (value: unknown = receipt) => ({ status: 0, signal: null, stdout: Buffer.from(JSON.stringify(value)), stderr: Buffer.alloc(0) })

it('USER_SOCKET operator receipt keeps TEST_ONLY scope and does not authorize a container', () => {
  const value = inspectUserSocketWorkerReadback(deployment, capture())
  assert.equal(value.status, 'PASS_READONLY_USER_SOCKET_WORKER')
  assert.equal(value.containersCreated, 0)
  assert.equal(value.formalAcceptance, 'NOT_VERIFIED')
})

it('late WSL stderr, crash and nonzero exit refuse despite valid stdout', () => {
  for (const changes of [{ stderr: Buffer.from('SYNTHETIC_WSL_WARNING') }, { status: 1 }, { signal: 'SIGTERM' }]) {
    assert.equal(inspectUserSocketWorkerReadback(deployment, { ...capture(), ...changes }).status, 'STOP_NO_CONTAINER_AUTHORIZED')
  }
})

it('wrong identity/groups, injected evidence, digest drift and forged FORMAL claims refuse', () => {
  for (const changes of [{ processIdentity: { ...receipt.processIdentity, groups: [] } },
    { processIdentity: { ...receipt.processIdentity, uid: 0 } }, { physicalTransport: 'INJECTED_TEST_ONLY' },
    { accessContractDigest: 'b'.repeat(64) }, { deploymentDigest: 'b'.repeat(64) }, { formalAcceptance: 'ACCEPTED' },
    { liveEnabled: true }, { dockerAccess: 'SUDO_DOCKER_TEST_ONLY' }, { endpoint: 'tcp://remote:2375' }]) {
    assert.equal(inspectUserSocketWorkerReadback(deployment, capture({ ...receipt, ...changes })).status, 'STOP_NO_CONTAINER_AUTHORIZED')
  }
})

it('permission error is retained without an authentication retry or fallback', () => {
  const first = 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock'
  const value = inspectUserSocketWorkerReadback(deployment, capture({ ...receipt, status: 'FAILED_TEST_ONLY_READONLY_PREREQUISITES',
    firstCliFailure: { exitCode: 1, observedFirstError: first } }))
  assert.equal(value.status, 'STOP_NO_CONTAINER_AUTHORIZED')
  assert.equal(value.firstUnderlyingError, first)
  assert.throws(() => inspectUserSocketWorkerReadback({ ...deployment, dockerAccess: 'SUDO_DOCKER_TEST_ONLY' }, capture()))
})
