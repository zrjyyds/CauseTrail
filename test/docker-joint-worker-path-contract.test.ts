import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Script } from 'node:vm'
import { it } from 'node:test'
import ts from 'typescript'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectControllerStableInstallationPackage } from '../src/multi-agent/controller-installation.js'
import { inspectWindowsLinuxDockerAccessContract } from '../src/execution/windows-linux-docker-bridge.js'
import { assertFrozenWorkerPathCompatibility, recovery } from '../scripts/docker-joint-fixed-grant-validation.js'
import { inspectBootstrapReviewInputs } from '../scripts/prepare-docker-joint-bootstrap.mjs'

const root = path.resolve('../outputs/causetrail-worker-path-contract-20261111')
const oldRoot = path.join(recovery.root, 'stable-review-package'), nextRoot = path.join(root, 'stable-review-package')
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const json = (filename: string) => JSON.parse(readFileSync(filename, 'utf8'))
const record = json(path.join(root, 'STABLE_PACKAGE.json'))
const previous = json(path.join(oldRoot, 'installation.json')), next = json(path.join(nextRoot, 'installation.json'))
const oldWorker = readFileSync(path.join(oldRoot, 'code/runtime/linux-worker.mjs'))
const newWorker = readFileSync(path.join(nextRoot, 'code/runtime/linux-worker.mjs'))
const proposal = json(path.resolve('../outputs/causetrail-e2e-parallel-20261111/DOCKER_PERMISSION_AND_RUNTIME_REQUEST.json')).proposedDeployment

// Execute only these actual bundle declarations in an empty VM. Never import
// the Worker CLI, provide process/require, or run Docker/preflight/container code.
function bundledInspector(bytes: Buffer) {
  const tree = ts.createSourceFile('actual-worker.mjs', bytes.toString('utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const variable = (name: string) => {
    const matches = tree.statements.filter(statement => ts.isVariableStatement(statement)
      && statement.declarationList.declarations.some(item => ts.isIdentifier(item.name) && item.name.text === name))
    assert.equal(matches.length, 1)
    return matches[0].getText(tree)
  }
  const functions = tree.statements.filter(statement => ts.isFunctionDeclaration(statement)
    && statement.name?.text === 'inspectWindowsLinuxDockerAccessContract')
  assert.equal(functions.length, 1)
  return new Script(variable('digest') + '\n' + variable('linuxPath') + '\n' + functions[0].getText(tree)
    + '\ninspectWindowsLinuxDockerAccessContract').runInNewContext(Object.create(null), { timeout: 1000 }) as typeof inspectWindowsLinuxDockerAccessContract
}
const oldInspect = bundledInspector(oldWorker), newInspect = bundledInspector(newWorker)
const access = () => ({ ...structuredClone(proposal.accessContract), daemonId: 'OFFLINE_ONLY', daemonVersion: '28.0.0', architecture: 'amd64' })

it('candidate Worker and Controller differ from frozen bytes only by the same one-character pathname fix', () => {
  for (const name of ['runtime/linux-worker.mjs', 'controller.mjs']) {
    const before = readFileSync(path.join(oldRoot, 'code', name), 'utf8'), after = readFileSync(path.join(nextRoot, 'code', name), 'utf8')
    const anchor = 'linuxPath = (value) => /^\\/(?:[A-Za-z0-9_-]+\\/)*[A-Za-z0-9_.-]+'
    assert.equal(before.split(anchor).length, 2)
    assert.equal(after, before.replace(anchor, anchor.replace('[A-Za-z0-9_.-]+', '[A-Za-z0-9_+.-]+')))
    assert.equal(Buffer.byteLength(after), Buffer.byteLength(before) + 1)
  }
  for (const file of next.files.filter((file: any) => !['controller.mjs', 'runtime/linux-worker.mjs'].includes(file.path))) {
    assert.deepEqual(file, previous.files.find((old: any) => old.path === file.path))
  }
})

it('Bridge and actual candidate Worker accept observed libstdc++ while old Worker reproduces the rejection', () => {
  const value = access()
  assert.ok(value.runtimeDependencies.some((pin: any) => pin.path === '/usr/lib/x86_64-linux-gnu/libstdc++.so.6.0.35'))
  inspectWindowsLinuxDockerAccessContract(value); newInspect(value)
  assert.throws(() => oldInspect(value), /BRIDGE_ACCESS_CONTRACT_REJECTED/)
})

it('Bridge and actual Worker both reject traversal, sensitive mounts, whitespace and shell syntax', () => {
  for (const filename of ['/usr/lib/../libstdc++.so.6', '/usr/lib/./libstdc++.so.6', '/mnt/c/libstdc++.so.6',
    '/usr/lib/lib;id.so', '/usr/lib/lib$(id).so', '/usr/lib/lib`id`.so', '/usr/lib/lib stdc++.so',
    '/usr/lib/libstdc++.so\n', '/usr/lib/libstdc++.so\0', '/usr/lib//libstdc++.so']) {
    const value = access(); value.runtimeDependencies[0].path = filename
    assert.throws(() => inspectWindowsLinuxDockerAccessContract(value), /BRIDGE_ACCESS_CONTRACT_REJECTED/)
    assert.throws(() => newInspect(value), /BRIDGE_ACCESS_CONTRACT_REJECTED/)
  }
  const value = access(); value.runtimeDependencies[0].sha256 = 'wrong'
  assert.throws(() => inspectWindowsLinuxDockerAccessContract(value)); assert.throws(() => newInspect(value))
})

it('existing stable-package inspector verifies all new raw bytes and metadata bindings', async () => {
  const inspected = await inspectControllerStableInstallationPackage({ packageRoot: nextRoot, expectedRequestDigest: record.requestDigest })
  assert.equal(inspected.rawSha256.installation, record.installationDigest)
  assert.equal(record.workerSha256, hash(newWorker))
  assert.equal(next.files.find((file: any) => file.path === 'runtime/linux-worker.mjs').sha256, hash(newWorker))
  for (const name of ['frozen-package.json', 'module-graph.json', 'staged-installation.json']) {
    assert.deepEqual(json(path.join(nextRoot, name)).files, next.files)
  }
  const assets = json(path.join(root, 'VALIDATOR_ASSET_MANIFEST.json'))
  assert.equal(assets.installationDigest, record.installationDigest)
  assert.equal(sha256Canonical(assets), record.validatorAssetManifestDigest)
  // This comparison is a file inventory, not a replacement for the exact
  // order-sensitive manifest digest verified above and pinned by the Task.
  assert.deepEqual([...assets.files].sort((a, b) => a.path.localeCompare(b.path)), next.files.filter((file: any) => file.path.startsWith('validator-assets/'))
    .map((file: any) => ({ ...file, path: file.path.slice('validator-assets/'.length) })))
  await assert.rejects(inspectControllerStableInstallationPackage({ packageRoot: nextRoot,
    expectedRequestDigest: hash(readFileSync(path.join(oldRoot, 'installation-request.json'))) }), /CONTROLLER_PACKAGE_BINDING_REJECTED/)
})

it('new version cannot inherit the old Plan, J2 signature scope or protected replacement contract', () => {
  assert.notEqual(next.versionId, previous.versionId); assert.notEqual(next.root, previous.root)
  assert.notEqual(record.installationDigest, recovery.installationDigest)
  assert.equal(hash(readFileSync(path.join(recovery.root, 'BOOTSTRAP_PLAN.json'))), recovery.planSha256)
  const plan = json(path.join(recovery.root, 'BOOTSTRAP_PLAN.json'))
  assert.equal(plan.files.find((file: any) => file.path === 'stable-review-package/code/runtime/linux-worker.mjs').sha256, hash(oldWorker))
  assert.notEqual(hash(newWorker), hash(oldWorker))
  // The production gate intentionally keeps rejecting the old deployment.
  assert.throws(() => assertFrozenWorkerPathCompatibility(proposal), /FIXED_GRANT_FROZEN_WORKER_PATH_REJECTED/)
  const replacement = readFileSync(path.resolve('scripts/Invoke-CauseTrailBootstrapEntryReplacement.ps1'), 'utf8')
  assert.ok(replacement.includes("planSha256='" + recovery.planSha256 + "'"))
  const generator = readFileSync(path.resolve('scripts/prepare-docker-joint-bootstrap.mjs'), 'utf8')
  assert.ok(generator.includes("installationDigest: '" + recovery.installationDigest + "'"))
})

it('W13, J1 and all existing signer bytes retain their verified final hashes', () => {
  const signedEntryReceipt = json(path.resolve('../outputs/causetrail-fixed-purpose-signing-20261111/targeted-final-1794408952316.json'))
  for (const pin of signedEntryReceipt.files) assert.equal(hash(readFileSync(pin.path)), pin.sha256, pin.path)
  const allowed = new Map(previous.files.map((file: any) => [file.path, file.sha256]))
  assert.equal(allowed.size, next.files.length)
  assert.equal(canonicalJson(next.files.map((file: any) => file.path)), canonicalJson(previous.files.map((file: any) => file.path)))
})

it('existing Bootstrap generator rejects retargeting its approved input profile to the new candidate', () => {
  const oldPolicy = json(path.join(recovery.root, 'inputs/old-maintenance-policy.raw.json'))
  const reuse = json(path.join(recovery.root, 'inputs/reuse-policy-input.json'))
  const review = json(path.join(recovery.root, 'inputs/bootstrap-review-input.json'))
  reuse.stableDeployment = { packageRoot: nextRoot, requestDigest: record.requestDigest, installationDigest: record.installationDigest }
  assert.throws(() => inspectBootstrapReviewInputs(oldPolicy, reuse, review), (error: any) =>
    error.actual === record.requestDigest && error.expected === hash(readFileSync(path.join(oldRoot, 'installation-request.json'))))
})
