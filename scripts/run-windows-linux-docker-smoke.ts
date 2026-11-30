import assert from 'node:assert/strict'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { bridgeSha256, createWindowsLinuxDockerTestExecutor,
  inspectWindowsLinuxDockerWorkerDeployment, type WindowsLinuxDockerWorkerDeployment } from '../src/execution/windows-linux-docker-bridge.js'

const imageId = 'sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413'
const content = 'process.stdout.write("CAUSETRAIL_SYNTHETIC_HELLO\\n")\n'

async function main() {
  const [authorization, deploymentFile, destination] = process.argv.slice(2)
  if (authorization !== '--execute-authorized-test-only' || !deploymentFile || !destination || process.argv.length !== 5) {
    throw new Error('EXPLICIT_BRIDGE_SMOKE_AUTHORIZATION_AND_PINNED_DEPLOYMENT_REQUIRED')
  }
  if (process.platform !== 'win32') throw new Error('WINDOWS_BRIDGE_SMOKE_REQUIRED')
  const deploymentPath = path.resolve(deploymentFile), info = await lstat(deploymentPath)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 8192
    || await realpath(deploymentPath) !== deploymentPath) throw new Error('SMOKE_DEPLOYMENT_FILE_REJECTED')
  const deployment = JSON.parse(await readFile(deploymentPath, 'utf8')) as WindowsLinuxDockerWorkerDeployment
  inspectWindowsLinuxDockerWorkerDeployment(deployment)
  const root = path.resolve(destination), parent = path.dirname(root)
  if (await realpath(parent) !== parent || (await lstat(parent)).isSymbolicLink()) throw new Error('SMOKE_OUTPUT_PARENT_REDIRECTED')
  await mkdir(root, { recursive: false })
  const source = path.join(root, 'input')
  await mkdir(source)
  await writeFile(path.join(source, 'hello.mjs'), content, { flag: 'wx' })
  const executor = createWindowsLinuxDockerTestExecutor({ deployment, imageId,
    files: [{ path: 'hello.mjs', sha256: bridgeSha256(content) }], commands: { node: '/usr/local/bin/node' } })
  const taskId = 'bridge-smoke-task', runId = 'bridge-smoke-' + path.basename(root).replace(/[^A-Za-z0-9_-]/g, '_').slice(-60)
  let guardCalls = 0
  const report: Record<string, unknown> = { scope: 'TEST_ONLY', purpose: 'SYNTHETIC_HELLO_ONLY', imageId,
    taskId, runId, deployment, modelCalls: 0, formalAcceptance: 'NOT_VERIFIED', liveEnabled: false }
  try {
    const result = await executor.execute({ command: 'node', args: ['hello.mjs'], workingDirectory: source,
      taskId, runId, timeoutMs: 10000, maxOutputBytes: 16384, useShell: false, environment: { LANG: 'C.UTF-8' },
      beforeDispatch() { guardCalls++ } })
    report.result = result
    assert.equal(guardCalls, 1)
    assert.equal(result.exitCode, 0)
    assert.equal(result.errorCode, undefined)
    assert.equal(result.timedOut, false)
    assert.equal(result.stdout, 'CAUSETRAIL_SYNTHETIC_HELLO\n')
    assert.equal(result.stderr, '')
    assert.equal(result.cleanupStatus, 'success')
    report.status = 'PASS_TEST_ONLY_BRIDGE_SMOKE'
  } catch (failure) {
    report.status = 'FAILED_TEST_ONLY_BRIDGE_SMOKE'
    const errors: string[] = []
    let current = failure
    for (let index = 0; index < 5 && current instanceof Error; index++) {
      errors.push(/^[A-Z0-9_]+$/.test(current.message) ? current.message : 'SMOKE_ASSERTION_OR_UNCLASSIFIED_ERROR')
      current = current.cause
    }
    report.errors = errors
    process.exitCode = 1
  } finally {
    report.guardCalls = guardCalls
    await writeFile(path.join(root, 'BRIDGE_SMOKE.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  }
}

await main().catch(() => { console.error('BRIDGE_SMOKE_PREPARATION_REFUSED'); process.exitCode = 1 })
