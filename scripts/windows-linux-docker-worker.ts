import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { inspectWindowsLinuxDockerWorkerPrerequisites, serveWindowsLinuxDockerTestWorker } from '../src/execution/windows-linux-docker-worker.js'
import { bridgeSha256, inspectWindowsLinuxDockerWorkerDeployment,
  type WindowsLinuxDockerWorkerDeployment } from '../src/execution/windows-linux-docker-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

async function main() {
  const [nodeSha256, workerSha256, deploymentDigest, dockerAccess, ...extra] = process.argv.slice(2)
  let deployment: WindowsLinuxDockerWorkerDeployment | undefined
  if (extra[0] === '--deployment-contract') {
    const encoded = extra[1]
    if (!encoded || encoded.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('BRIDGE_DEPLOYMENT_ENCODING_REJECTED')
    const bytes = Buffer.from(encoded, 'base64url')
    if (bytes.toString('base64url') !== encoded) throw new Error('BRIDGE_DEPLOYMENT_ENCODING_REJECTED')
    deployment = JSON.parse(bytes.toString('utf8')) as WindowsLinuxDockerWorkerDeployment
    inspectWindowsLinuxDockerWorkerDeployment(deployment)
    extra.splice(0, 2)
  }
  const mode = extra[0]
  const workerPath = fileURLToPath(import.meta.url)
  const regular = (filename: string, expected: string | undefined) => {
    const info = lstatSync(filename)
    if (!expected || !/^[a-f0-9]{64}(?![\s\S])/.test(expected) || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1
      || realpathSync(filename) !== filename || bridgeSha256(readFileSync(filename)) !== expected) throw new Error('BRIDGE_WORKER_PIN_REJECTED')
  }
  if (process.platform !== 'linux' || !deploymentDigest || !/^[a-f0-9]{64}(?![\s\S])/.test(deploymentDigest)
    || (dockerAccess !== 'USER_SOCKET' && dockerAccess !== 'SUDO_DOCKER_TEST_ONLY')
    || (mode !== undefined && mode !== '--readonly-preflight') || extra.length !== (mode ? 1 : 0)) throw new Error('BRIDGE_LINUX_WORKER_REQUIRED')
  regular(process.execPath, nodeSha256); regular(workerPath, workerSha256)
  if (deployment) {
    if (!deployment.accessContract || sha256Canonical(deployment) !== deploymentDigest
      || deployment.nodePath !== process.execPath || deployment.workerPath !== workerPath
      || deployment.nodeSha256 !== nodeSha256 || deployment.workerSha256 !== workerSha256
      || deployment.dockerAccess !== dockerAccess) throw new Error('BRIDGE_DEPLOYMENT_BINDING_REJECTED')
    regular('/usr/bin/docker', deployment.accessContract.dockerCliSha256)
    for (const pin of deployment.accessContract.runtimeDependencies) regular(pin.path, pin.sha256)
  }
  if (Object.keys(process.env).some(key => !['PATH', 'HOME', 'LANG'].includes(key)) || process.env.PATH !== '/usr/bin:/bin') {
    throw new Error('BRIDGE_WORKER_ENVIRONMENT_REJECTED')
  }
  if (mode === '--readonly-preflight') {
    const result = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess, accessContract: deployment?.accessContract })
    process.stdout.write(JSON.stringify({ ...result, deploymentDigest }) + '\n')
    if (result.status !== 'PASS_TEST_ONLY_READONLY_PREREQUISITES') process.exitCode = 1
    return
  }
  await serveWindowsLinuxDockerTestWorker({ deploymentDigest, dockerAccess, accessContract: deployment?.accessContract,
    validatorAssets: deployment?.validatorAssets })
}

process.stderr.on('error', () => undefined)
await main().catch((error: unknown) => {
  const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BRIDGE_WORKER_FAILED'
  // Known, bounded readback observations contain hashes and reviewed errors only.
  const cause = error instanceof Error ? error.cause as { protocol?: string } | undefined : undefined
  process.stderr.write(JSON.stringify({ errorCode: code,
    ...(cause?.protocol === 'causetrail-windows-linux-docker-readonly-preflight-v1' ? { preflight: cause } : {}) }) + '\n')
  process.exitCode = 1
})
