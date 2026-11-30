import assert from 'node:assert/strict'
import { it } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

const sha256 = content => createHash('sha256').update(content).digest('hex')

it('runtime extraction refuses without the explicit operator guard before any platform or Docker operation', () => {
  const result = spawnSync('python', ['scripts/extract-windows-linux-docker-node.py'], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 1)
  const report = JSON.parse(result.stdout)
  assert.equal(report.status, 'REFUSED')
  assert.equal(report.error, 'EXPLICIT_RUNTIME_EXTRACTION_AUTHORIZATION_REQUIRED')
  assert.equal(report.formalAcceptance, 'NOT_VERIFIED')
})

it('synthetic bridge smoke refuses without its separate operator guard before the WSL launcher', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/run-windows-linux-docker-smoke.ts'], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'BRIDGE_SMOKE_PREPARATION_REFUSED')
  assert.equal(result.stdout, '')
})

it('build-only entry records every input pin and refuses an existing target without overwrite', async () => {
  await mkdir(path.resolve('outputs'), { recursive: true })
  assert.equal(await realpath('outputs'), path.resolve('outputs'))
  const parent = await realpath(await mkdtemp(path.resolve('outputs/worker-build-test-'))), target = path.join(parent, 'bundle')
  const invoke = () => spawnSync(process.execPath, ['scripts/build-windows-linux-docker-worker.mjs', target], { encoding: 'utf8', windowsHide: true })
  const result = invoke()
  assert.equal(result.status, 0, result.stderr)
  const worker = await readFile(path.join(target, 'worker.mjs'))
  const manifest = JSON.parse(await readFile(path.join(target, 'WORKER_BUILD.json'), 'utf8'))
  assert.equal(manifest.workerSha256, sha256(worker))
  assert.equal(manifest.scope, 'TEST_ONLY')
  assert.equal(manifest.deployment, 'NOT_PERFORMED')
  assert.ok(manifest.build.inputs.some(item => item.path === 'src/execution/windows-linux-docker-worker.ts'))
  assert.ok(manifest.build.inputs.some(item => item.path === 'src/execution/linux-docker-candidate.ts'))
  assert.ok(manifest.build.dependencies.some(item => item.path === 'package-lock.json'))
  assert.ok(manifest.build.externalImports.every(item => item.startsWith('node:')))
  for (const item of [...manifest.build.inputs, ...manifest.build.dependencies]) {
    const content = await readFile(path.resolve(item.path))
    assert.equal(item.sha256, sha256(content), item.path)
    assert.equal(item.bytes, content.length, item.path)
  }
  assert.notEqual(invoke().status, 0)
  assert.equal(sha256(await readFile(path.join(target, 'worker.mjs'))), manifest.workerSha256)
})
