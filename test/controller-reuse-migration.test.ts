import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { bindControllerRun, createControllerInstallation, pinControllerRunContract } from '../src/multi-agent/controller-installation.js'
import { assertControllerReuseFormalReady, createControllerInstallationRecord, createControllerRunSecurityScope,
  inspectControllerRunPreparation } from '../src/multi-agent/controller-reuse-readiness.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { tokenFixture } from './trial-token-budget-fixture.js'

const hash = 'a'.repeat(64)
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'controller-migration-'))
  const installationRoot = path.join(root, 'installation')
  await mkdir(installationRoot)
  await writeFile(path.join(installationRoot, 'controller.mjs'), 'export const version=1\n')
  await writeFile(path.join(installationRoot, 'dependency.mjs'), 'export const dependency=1\n')
  const installation = await createControllerInstallation({ versionId: 'controller-v1', root: installationRoot,
    controllerEntry: 'controller.mjs', files: ['controller.mjs', 'dependency.mjs'] })
  const installationDigest = sha256Canonical(installation)
  const record = await createControllerInstallationRecord({ installation, installationDigest, evidence: {
    reviewApprovalDigest: hash, maintenanceGrantDigest: hash, dispatchDigest: hash, independentReadbackDigest: hash,
    accessPolicyDigest: hash, integrityDigest: hash, moduleGraphDigest: hash } })
  const createRun = async (id: string) => {
    const runRoot = path.join(root, id)
    await mkdir(runRoot)
    const paths = { workspaceRoot: path.join(runRoot, 'workspace'), evidenceRoot: path.join(runRoot, 'evidence'),
      logsRoot: path.join(runRoot, 'logs'), stateRoot: path.join(runRoot, 'state') }
    for (const directory of Object.values(paths)) await mkdir(directory)
    const { task: template, grant } = tokenFixture()
    const task = { ...template, taskId: 'task-' + id, runId: id,
      sourcePath: path.join(paths.workspaceRoot, 'source.ts'), runnerPath: path.join(paths.workspaceRoot, 'check.mjs') }
    Object.assign(grant, { taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task),
      attempts: { A: id + '-attempt-A', B: id + '-attempt-B' } })
    const binding = await bindControllerRun({ installation, installationDigest, task, runRoot, existingRuns: [] })
    const authorization = { mode: 'OFFLINE_CONTRACT_FIXTURE', taskId: task.taskId, runId: task.runId }
    const policy = { tools: ['write_file', 'run_command'] }
    const contract = pinControllerRunContract(binding, { authorization, tokenGrant: grant, policy })
    const observedSecurity = { agents: { SUPERVISOR: 'supervisor-' + id, EXECUTOR: 'executor-' + id },
      sandbox: { backend: 'linux-docker' as const, imageDigest: 'sha256:' + hash, configurationDigest: hash },
      validator: { testDefinitionDigest: hash, executionPolicyDigest: hash, acceptanceRuleDigest: hash }, paths }
    const securityScope = createControllerRunSecurityScope({ binding, task, tokenGrant: grant,
      providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, toolPolicy: policy, ...observedSecurity })
    return { installation, installationDigest, record, recordDigest: sha256Canonical(record), binding, contract,
      task, existingRuns: [] as (typeof binding)[], authorization, tokenGrant: grant, policy, securityScope,
      securityScopeDigest: sha256Canonical(securityScope), providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, observedSecurity }
  }
  return { root, createRun, installationRoot }
}

it('two Run scopes reuse one version with real disjoint directories but cannot mint installation trust', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b')
  a.existingRuns = [b.binding]; b.existingRuns = [a.binding]
  const before = await readFile(path.join(app.installationRoot, 'controller.mjs'))
  for (const run of [a, b]) {
    const result = await inspectControllerRunPreparation(run)
    assert.equal(result.status, 'CONTROLLER_PREPARATION_CONTENT_VERIFIED')
    assert.equal(result.installationTrust, 'NOT_VERIFIED')
    assert.equal(result.currentPermissions, 'NOT_VERIFIED')
    assert.equal(result.sandboxAcceptance, 'NOT_VERIFIED')
    assert.equal(result.validatorExecution, 'NOT_VERIFIED')
    assert.equal(result.liveEnabled, false)
    assert.equal(result.migration, 'REQUIRES_APPROVAL')
  }
  assert.equal(a.installationDigest, b.installationDigest)
  assert.equal(a.recordDigest, b.recordDigest)
  assert.notEqual(a.securityScopeDigest, b.securityScopeDigest)
  assert.deepEqual(await readFile(path.join(app.installationRoot, 'controller.mjs')), before)
})

it('installation content or independent evidence record pins cannot drift', async () => {
  const app = await fixture(), run = await app.createRun('a')
  const record = { ...run.record, evidence: { ...run.record.evidence, independentReadbackDigest: 'b'.repeat(64) } }
  await assert.rejects(inspectControllerRunPreparation({ ...run, record }), /INSTALLATION_RECORD_REJECTED/)
  await writeFile(path.join(app.installationRoot, 'dependency.mjs'), 'export const dependency=2\n')
  await assert.rejects(inspectControllerRunPreparation(run), /CONTENT_CHANGED/)
})

it('cross Run budget, authorization or contract reuse is rejected', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b')
  for (const changed of [{ tokenGrant: b.tokenGrant }, { authorization: b.authorization }, { contract: b.contract }]) {
    await assert.rejects(inspectControllerRunPreparation({ ...a, ...changed }))
  }
})

it('current runtime models, policy, Sandbox, Validator and path configuration must match pinned scope', async () => {
  const app = await fixture(), run = await app.createRun('a'), observed = run.observedSecurity
  const changes = [
    { ...observed, agents: { ...observed.agents, EXECUTOR: 'other-executor' } },
    { ...observed, sandbox: { ...observed.sandbox, imageDigest: 'sha256:' + 'b'.repeat(64) } },
    { ...observed, validator: { ...observed.validator, testDefinitionDigest: 'b'.repeat(64) } },
    { ...observed, paths: { ...observed.paths, evidenceRoot: observed.paths.workspaceRoot } },
  ]
  for (const observedSecurity of changes) {
    await assert.rejects(inspectControllerRunPreparation({ ...run, observedSecurity }), /SECURITY_SCOPE_REJECTED/)
  }
  await assert.rejects(inspectControllerRunPreparation({ ...run, policy: { tools: ['unrestricted'] } }), /RUN_CONTRACT_REJECTED/)
  await assert.rejects(inspectControllerRunPreparation({ ...run, providerConfiguration: {
    ...run.providerConfiguration, EXECUTOR: { ...run.providerConfiguration.EXECUTOR, model: 'unapproved' } } }), /PROVIDER_REJECTED/)
})

it('expired Run authorization and forged security fields fail closed', async () => {
  const app = await fixture(), run = await app.createRun('a')
  await assert.rejects(inspectControllerRunPreparation({ ...run, now: Date.parse(run.tokenGrant.expiresAt) }), /AUTHORIZATION_BINDING_REJECTED/)
  await assert.rejects(inspectControllerRunPreparation({ ...run, securityScope: { ...run.securityScope, liveEnabled: true } } as typeof run))
})

it('overlapping or missing real Evidence paths are rejected even when pins are recomputed', async () => {
  const app = await fixture(), run = await app.createRun('a')
  for (const evidenceRoot of [run.observedSecurity.paths.workspaceRoot, app.installationRoot,
    path.join(run.binding.runRoot, 'missing')]) {
    const observedSecurity = { ...run.observedSecurity, paths: { ...run.observedSecurity.paths, evidenceRoot } }
    const securityScope = createControllerRunSecurityScope({ ...run, ...observedSecurity, toolPolicy: run.policy })
    await assert.rejects(inspectControllerRunPreparation({ ...run, observedSecurity, securityScope,
      securityScopeDigest: sha256Canonical(securityScope) }))
  }
})

it('task source cannot point outside the Run workspace even with consistent recomputed pins', async () => {
  const app = await fixture(), run = await app.createRun('a')
  const task = { ...run.task, sourcePath: path.join(app.root, 'outside.ts') }
  const binding = { ...run.binding, taskDigest: sha256Canonical(task) }
  const tokenGrant = { ...run.tokenGrant, taskDigest: sha256Canonical(task) }
  const contract = pinControllerRunContract(binding, { authorization: run.authorization, tokenGrant, policy: run.policy })
  const securityScope = createControllerRunSecurityScope({ ...run, ...run.observedSecurity, task, binding, tokenGrant,
    toolPolicy: run.policy })
  await assert.rejects(inspectControllerRunPreparation({ ...run, task, binding, tokenGrant, contract, securityScope,
    securityScopeDigest: sha256Canonical(securityScope) }), /WORKSPACE_REJECTED/)
})

it('linked Evidence directory cannot gain authority through a recomputed content digest', async test => {
  const app = await fixture(), run = await app.createRun('a'), alias = path.join(run.binding.runRoot, 'linked-evidence')
  try { await symlink(run.observedSecurity.paths.evidenceRoot, alias, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { test.skip('OS link privilege unavailable'); return }; throw error }
  const observedSecurity = { ...run.observedSecurity, paths: { ...run.observedSecurity.paths, evidenceRoot: alias } }
  const securityScope = createControllerRunSecurityScope({ ...run, ...observedSecurity, toolPolicy: run.policy })
  await assert.rejects(inspectControllerRunPreparation({ ...run, observedSecurity, securityScope,
    securityScopeDigest: sha256Canonical(securityScope) }), /DIRECTORY_REJECTED/)
  const knownAlias = path.join(app.root, 'known-run-link')
  await symlink(run.binding.runRoot, knownAlias, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(inspectControllerRunPreparation({ ...run,
    existingRuns: [{ ...run.binding, runId: 'other-run', runRoot: knownAlias }] }), /DIRECTORY_REJECTED/)
})

it('ordinary JSON and boolean trust claims cannot become formal reusable Controller authority', () => {
  assert.throws(() => assertControllerReuseFormalReady(), /TRUSTED_INSTALLATION_REQUIRED/)
  assert.throws(() => assertControllerReuseFormalReady({ kind: 'WINDOWS_JOINT_DEPLOYMENT_PROOF' }), /DEPLOYMENT_CAPABILITY_REQUIRED/)
  assert.throws(() => assertControllerReuseFormalReady({ kind: 'WINDOWS_JOINT_DEPLOYMENT_PROOF', trusted: true } as never), /DEPLOYMENT_CAPABILITY_REQUIRED/)
})
