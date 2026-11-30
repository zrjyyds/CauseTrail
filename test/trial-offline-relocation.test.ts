import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { before, it } from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rename, unlink, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createJointDeploymentManifest, inspectJointDeployment, type JointDeploymentManifest } from '../src/multi-agent/trial-joint-readiness.js'
import { createOfflineJointCopy, inspectOfflineJointCopy } from '../src/multi-agent/trial-offline-relocation.js'

let manifest: JointDeploymentManifest, digest: string, root: string, directory: string
let configurationPath: string
before(async () => {
  manifest = JSON.parse(await readFile(process.env.JOINT_TEST_MANIFEST!, 'utf8'))
  digest = sha256Canonical(manifest)
  const copy = await createOfflineJointCopy(manifest, digest)
  root = copy.root; directory = copy.directory
  configurationPath = path.join(directory, 'probe-configuration.json')
  await writeFile(configurationPath, JSON.stringify({ root, sourceRoot: manifest.sourceRoot, files: manifest.files,
    trace: path.join(directory, 'module-trace.jsonl') }), { flag: 'wx' })
  await writeFile(path.join(directory, 'copy-observation.json'), JSON.stringify(copy, null, 2), { flag: 'wx' })
})

async function probe(attack?: string) {
  const uri = (file: string) => pathToFileURL(path.join(root, file)).href
  const args = ['--import', uri('test/coding-v2-network-guard.mjs'),
    '--import', uri('test/joint-relocation-boundary.mjs'), '--import', uri('node_modules/tsx/dist/loader.mjs'),
    path.join(root, 'test/joint-relocation-probe.ts')]
  if (attack) args.push(attack, attack === 'esm-escape'
    ? pathToFileURL(path.join(manifest.sourceRoot, 'node_modules/typescript/lib/typescript.js')).href
    : path.join(manifest.sourceRoot, 'node_modules/typescript/lib/typescript.js'))
  const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    PATH: path.dirname(process.execPath), TEMP: os.tmpdir(), TMP: os.tmpdir(),
    TSX_DISABLE_CACHE: '1', TSX_TSCONFIG_PATH: path.join(root, 'tsconfig.json'),
    JOINT_RELOCATION_CONFIGURATION: configurationPath }
  const child = spawn(process.execPath, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', bytes => { stdout += bytes })
  child.stderr.on('data', bytes => { stderr += bytes })
  const timer = setTimeout(() => child.kill(), 30000)
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
    await writeFile(path.join(directory, (attack ?? 'success') + '.json'), JSON.stringify({ code, stdout, stderr }, null, 2), { flag: 'wx' })
    return { code, stdout, stderr }
  } finally { clearTimeout(timer) }
}

it('selected copy pins content but never grants protected deployment or LIVE', async () => {
  const result = await inspectOfflineJointCopy(manifest, digest, root)
  assert.equal(result.status, 'OFFLINE_COPY_CONTENT_VERIFIED')
  assert.equal(result.acl, 'NOT_VERIFIED'); assert.equal(result.liveEnabled, false)
})

it('relocated tsx ESM/CJS controller and TypeScript standard libraries load without source fallback', async () => {
  const result = await probe()
  assert.equal(result.code, 0, result.stderr)
  const observed = JSON.parse(result.stdout.trim())
  assert.equal(observed.realModelRequests, 0); assert.equal(observed.workerRuns, 0)
  assert.ok(observed.compiler.startsWith(root + path.sep)); assert.ok(observed.libraries.length > 30)
  const trace = (await readFile(path.join(directory, 'module-trace.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.ok(trace.some(item => item.kind === 'CJS_RESOLVE' && item.file.endsWith('index.cjs')))
  assert.ok(trace.some(item => item.kind === 'ESM_LOAD' && item.file.endsWith('trial-joint-controller.ts')))
  assert.ok(trace.every(item => item.file.startsWith(root + path.sep)))
})

for (const attack of ['esm-escape', 'cjs-escape']) it(`source workspace module fallback rejected: ${attack}`, async () => {
  const result = await probe(attack)
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /JOINT_RELOCATION_MODULE_BOUNDARY_REJECTED/)
})

it('wrong offline Node absolute path rejected even with the same manifest', async () => {
  await assert.rejects(inspectOfflineJointCopy(manifest, digest, root, manifest.node.target), /NODE_PATH_REJECTED/)
})

it('original readiness still rejects D Controller versus C Worker Node paths', async () => {
  await assert.rejects(inspectJointDeployment(manifest, digest, { controllerNode: process.execPath,
    hostNode: process.execPath, workerNode: manifest.node.target }), /NODE_PATH_MISMATCH/)
})

it('manifest digest substitution rejected', async () => {
  await assert.rejects(inspectOfflineJointCopy(manifest, '0'.repeat(64), root), /MANIFEST_REJECTED/)
})

it('a fabricated deployment acceptance label is never inherited by offline copy inspection', async () => {
  const forged = { ...manifest, deployment: 'VERIFIED' } as unknown as JointDeploymentManifest
  await assert.rejects(inspectOfflineJointCopy(forged, sha256Canonical(forged), root), /MANIFEST_REJECTED/)
})

it('target path traversal rejected without reading external files', async () => {
  const changed = { ...manifest, files: [{ ...manifest.files[0], target: 'controller/../outside.ts' }] }
  await assert.rejects(inspectOfflineJointCopy(changed, sha256Canonical(changed), root), /ROOT_REJECTED/)
})

it('missing frozen file rejected', async () => {
  const file = path.join(root, 'tsconfig.json')
  await rename(file, file + '.saved')
  try { await assert.rejects(inspectOfflineJointCopy(manifest, digest, root), /ENOENT/) }
  finally { await rename(file + '.saved', file) }
})

it('changed frozen bytes rejected', async () => {
  const file = path.join(root, 'tsconfig.json'), bytes = await readFile(file)
  await writeFile(file, '{}')
  try { await assert.rejects(inspectOfflineJointCopy(manifest, digest, root), /CONTENT_CHANGED/) }
  finally { await writeFile(file, bytes) }
})

it('unlisted file rejected instead of silently widening the package', async () => {
  const file = path.join(root, 'unexpected.json')
  await writeFile(file, '{}', { flag: 'wx' })
  try { await assert.rejects(inspectOfflineJointCopy(manifest, digest, root), /UNLISTED_FILE/) }
  finally { await unlink(file) }
})

it('junction redirection rejected even when redirected bytes match', async () => {
  const original = path.join(root, 'src')
  await rename(original, original + '-saved')
  await symlink(original + '-saved', original, 'junction')
  try { await assert.rejects(inspectOfflineJointCopy(manifest, digest, root), /LINK_REJECTED/) }
  finally { await unlink(original); await rename(original + '-saved', original) }
})

it('source content changed after observation cannot be copied as the frozen bytes', async () => {
  const source = await mkdtemp(path.join(os.tmpdir(), 'relocation-source-negative-'))
  await mkdir(path.join(source, 'src'))
  const file = path.join(source, 'src/probe.ts')
  await writeFile(file, 'export const value = 1')
  const fixture = await createJointDeploymentManifest({ sourceRoot: source, nodeSource: process.execPath,
    nodeTarget: process.execPath, files: [{ role: 'CONTROLLER_PRIVATE', source: 'src/probe.ts', target: 'controller/src/probe.ts' }] })
  await writeFile(file, 'export const value = 2')
  await assert.rejects(createOfflineJointCopy(fixture, sha256Canonical(fixture)), /SOURCE_CHANGED/)
})

it('copy remains independently verifiable and does not require reading original source', async () => {
  const result = await inspectOfflineJointCopy(manifest, digest, root)
  assert.equal(result.windowsIdentity, 'NOT_VERIFIED')
  const source = await mkdtemp(path.join(os.tmpdir(), 'relocation-independent-source-'))
  await writeFile(path.join(source, 'package.json'), '{}')
  const fixture = await createJointDeploymentManifest({ sourceRoot: source, nodeSource: process.execPath,
    nodeTarget: process.execPath, files: [{ role: 'CONTROLLER_PRIVATE', source: 'package.json', target: 'controller/package.json' }] })
  const frozenDigest = sha256Canonical(fixture)
  const copied = await createOfflineJointCopy(fixture, frozenDigest)
  await rename(source, source + '-unavailable')
  assert.equal((await inspectOfflineJointCopy(fixture, frozenDigest, copied.root)).sourceManifestDigest, frozenDigest)
  console.log('OFFLINE_RELOCATION_EVIDENCE=' + directory)
})
