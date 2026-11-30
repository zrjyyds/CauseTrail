import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, writeFile, link, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { bindControllerRun, createControllerInstallation, inspectControllerInstallation,
  inspectControllerRunBinding } from '../src/multi-agent/controller-installation.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-controller-installation-'))
  const installationRoot = path.join(root, 'installation'), runA = path.join(root, 'run-a'), runB = path.join(root, 'run-b')
  for (const directory of [installationRoot, runA, runB]) await mkdir(directory)
  await writeFile(path.join(installationRoot, 'controller.mjs'), 'export const version = 1\n')
  const installation = await createControllerInstallation({ root: installationRoot, versionId: 'compatibility-v1',
    controllerEntry: 'controller.mjs', files: ['controller.mjs'] })
  const installationDigest = sha256Canonical(installation)
  const taskA = { taskId: 'task-a', runId: 'run-a', objective: 'first ordinary task' }
  const taskB = { taskId: 'task-b', runId: 'run-b', objective: 'second ordinary task' }
  return { root, installationRoot, installation, installationDigest, runA, runB, taskA, taskB }
}

it('two ordinary runs reuse one installation without mutating it or granting formal authority', async () => {
  const app = await fixture(), file = path.join(app.installationRoot, 'controller.mjs')
  const before = await readFile(file)
  const a = await bindControllerRun({ ...app, task: app.taskA, runRoot: app.runA, existingRuns: [] })
  const b = await bindControllerRun({ ...app, task: app.taskB, runRoot: app.runB, existingRuns: [a] })
  assert.equal(a.installationDigest, b.installationDigest)
  assert.notEqual(a.taskDigest, b.taskDigest)
  assert.notEqual(a.runRoot, b.runRoot)
  for (const [binding, task, existingRuns] of [[a, app.taskA, [b]], [b, app.taskB, [a]]] as const) {
    const inspection = await inspectControllerRunBinding({ ...app, binding, task, existingRuns })
    assert.equal(inspection.status, 'CONTROLLER_RUN_BINDING_VERIFIED')
    assert.equal(inspection.scope, 'ORDINARY_SOURCE_COMPATIBILITY_ONLY')
    assert.equal(inspection.formalAcceptance, 'NOT_VERIFIED')
    assert.equal(inspection.liveEnabled, false)
  }
  assert.deepEqual(await readFile(file), before)
  assert.deepEqual(await readdir(app.installationRoot), ['controller.mjs'])
  assert.deepEqual(await readdir(app.runA), [])
  assert.deepEqual(await readdir(app.runB), [])
  assert.equal(Object.hasOwn(app.installation, 'taskId'), false)
  assert.equal(Object.hasOwn(app.installation, 'runId'), false)
})

it('cross task, run, task content and installation bindings are rejected', async () => {
  const app = await fixture()
  const binding = await bindControllerRun({ ...app, task: app.taskA, runRoot: app.runA, existingRuns: [] })
  for (const task of [app.taskB, { ...app.taskA, taskId: 'other-task' }, { ...app.taskA, runId: 'other-run' },
    { ...app.taskA, objective: 'changed objective' }]) {
    await assert.rejects(inspectControllerRunBinding({ ...app, binding, task, existingRuns: [] }), /RUN_BINDING_REJECTED/)
  }
  await assert.rejects(inspectControllerRunBinding({ ...app, task: app.taskA, existingRuns: [],
    binding: { ...binding, installationDigest: '0'.repeat(64) } }), /RUN_BINDING_REJECTED/)
})

it('reused run identities and overlapping run or installation roots are rejected', async () => {
  const app = await fixture()
  const existing = await bindControllerRun({ ...app, task: app.taskA, runRoot: app.runA, existingRuns: [] })
  const nested = path.join(app.runA, 'nested')
  await mkdir(nested)
  for (const runRoot of [app.runA, nested, app.root]) {
    await assert.rejects(bindControllerRun({ ...app, task: app.taskB, runRoot, existingRuns: [existing] }), /OVERLAP/)
  }
  await assert.rejects(bindControllerRun({ ...app, task: app.taskA, runRoot: app.runB, existingRuns: [existing] }), /REUSE/)
  await assert.rejects(bindControllerRun({ ...app, task: app.taskB, runRoot: app.installationRoot, existingRuns: [] }), /INSTALLATION_OVERLAP/)
})

it('changed code, modified pins and invented authority fields fail closed', async () => {
  const app = await fixture()
  await assert.rejects(inspectControllerInstallation(app.installation, '0'.repeat(64)), /DIGEST_REJECTED/)
  const forged = { ...app.installation, files: [{ ...app.installation.files[0], sha256: '0'.repeat(64) }] }
  await assert.rejects(inspectControllerInstallation(forged, sha256Canonical(forged)), /CONTENT_CHANGED/)
  for (const field of ['taskId', 'runId', 'formalAcceptance', 'grant']) {
    const mixed = { ...app.installation, [field]: 'forged' }
    await assert.rejects(inspectControllerInstallation(mixed, sha256Canonical(mixed)))
  }
  await writeFile(path.join(app.installationRoot, 'controller.mjs'), 'export const version = 2\n')
  await assert.rejects(bindControllerRun({ ...app, task: app.taskA, runRoot: app.runA, existingRuns: [] }), /CONTENT_CHANGED/)
})

it('unsafe file inventories and linked code paths are rejected', async test => {
  const app = await fixture()
  const options = { root: app.installationRoot, versionId: 'compatibility-v1', controllerEntry: 'controller.mjs' }
  for (const files of [[], ['controller.mjs', 'controller.mjs'], ['controller.mjs', 'CONTROLLER.mjs'],
    ['../controller.mjs'], ['/controller.mjs']]) {
    await assert.rejects(createControllerInstallation({ ...options, files }))
  }
  await link(path.join(app.installationRoot, 'controller.mjs'), path.join(app.installationRoot, 'alias.mjs'))
  await assert.rejects(inspectControllerInstallation(app.installation, app.installationDigest), /REGULAR_PATH/)
  try { await symlink(app.runA, path.join(app.root, 'linked-run'), process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { test.skip('OS link privilege unavailable'); return }; throw error }
  const clean = await fixture()
  await assert.rejects(bindControllerRun({ ...clean, task: clean.taskA,
    runRoot: path.join(app.root, 'linked-run'), existingRuns: [] }), /LINK_REJECTED/)
})
