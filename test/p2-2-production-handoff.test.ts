import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { bindCurrentUserCodingTask, currentUserRunTaskSchema, loadRunAuthorizationBinding,
  runInputManifestSchema, runInputPlanSchema, versionPackageSchema, type LoadedRunInput } from '../src/multi-agent/current-user-run-input.js'
import { currentUserRunAutomationSchema } from '../src/multi-agent/docker-joint-run-policy.js'
import { versionGrantScope } from '../src/multi-agent/current-user-grant.js'
import { parseTokenTrialGrant } from '../src/multi-agent/trial-token-contract.js'

const root = process.env.CAUSETRAIL_P2_HANDOFF_TEST_ROOT!
assert.ok(root && path.isAbsolute(root) && /causetrail-p2-[23]-final-/.test(root))
const at = (filename: string) => path.join(root, filename)
const read = (filename: string) => JSON.parse(readFileSync(at(filename), 'utf8'))
const config = read('HANDOFF_INPUTS.json')
const request = read('grant-request/REQUEST_INDEX.json')
const sha = (filename: string) => createHash('sha256').update(readFileSync(filename)).digest('hex')

test('Frozen Capture forwards six, five and eight Consumer arguments in their exact roles', () => {
  const testRoot = mkdtempSync(at('capture-arguments-test-'))
  const recorder = path.join(testRoot, 'record.mjs'), bind = path.join(testRoot, 'binding.json')
  writeFileSync(recorder, 'console.log(JSON.stringify(process.argv.slice(2)))', { flag: 'wx' })
  writeFileSync(bind, '{}', { flag: 'wx' })
  const grants = path.join(testRoot, 'empty-test-directory')
  mkdirSync(grants)
  for (const [mode, extra, count] of [
    ['version-install', [grants], 6], ['version-finalize', [grants], 6],
    ['run-input-preflight', [], 5], ['version-preflight', [], 5], ['version-inspect', [], 5],
    ['run-input-launch', [grants, bind, sha(bind)], 8], ['run-input-guardian', [grants, bind, sha(bind)], 8],
  ] as const) {
    const evidence = path.join(testRoot, 'logs', mode)
    const routed = [mode, request.manifest.path, request.manifest.sha256, request.controllerPackage.path, request.controllerPackage.sha256]
    const result = spawnSync(process.execPath, [at('Capture-Run.mjs'), process.execPath, recorder, ...routed, evidence, ...extra], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const observed = JSON.parse(readFileSync(path.join(evidence, 'stdout.raw.log'), 'utf8'))
    assert.equal(observed.length, count)
    assert.deepEqual(observed, [...routed, ...extra])
    assert.ok(!observed.includes(evidence))
  }
  for (const [mode, authority] of [
    ['version-install', []], ['version-finalize', [path.join(testRoot, 'absent-grants')]],
    ['run-input-launch', [grants]], ['run-input-guardian', [grants, path.join(testRoot, 'absent-binding'), sha(bind)]],
    ['run-input-guardian', [path.join(testRoot, 'overlap'), bind, sha(bind)]],
  ] as const) {
    const evidence = path.join(testRoot, 'failed-' + mode)
    const args = [mode, request.manifest.path, request.manifest.sha256, request.controllerPackage.path, request.controllerPackage.sha256]
    assert.notEqual(spawnSync(process.execPath, [at('Capture-Run.mjs'), process.execPath, recorder, ...args, evidence, ...authority]).status, 0)
    assert.equal(existsSync(evidence), false)
  }
})

test('Frozen applicant, historical signer read-only path and actual Run Binding Consumer agree', async () => {
  const signer = await import(pathToFileURL(at('Owner-Grant-Signer.mjs')).href)
  const verified = await signer.readSigningRequest()
  assert.equal(verified.index.sha256, sha(at('grant-request/REQUEST_INDEX.json')))
  const plan = runInputPlanSchema.parse(verified.values.runPlan), spec = versionPackageSchema.parse(verified.release.spec)
  const manifest = runInputManifestSchema.parse(verified.values.manifest)
  const task = currentUserRunTaskSchema.parse(verified.values.task)
  parseTokenTrialGrant(verified.values.token, task)
  const deployment = read('candidate/worker.json')
  const bound = loadRunAuthorizationBinding({ plan, spec, manifest, deployment, controllerPackageSha256: request.controllerPackage.sha256,
    tokenGrantSha256: request.token.sha256, grant: verified.values.token, binding: { manifestSha256: request.manifest.sha256,
      planSha256: request.runPlan.sha256, packageSha256: request.runPackage.sha256 } } as LoadedRunInput,
  request.binding.path, request.binding.sha256)
  for (const [purpose, scope] of Object.entries(bound.scopes)) {
    assert.deepEqual(scope, verified.scopes[purpose])
    assert.equal(scope.launchBindingSha256, request.binding.sha256)
  }
  for (const purpose of ['INSTALL', 'FINALIZE'] as const) {
    assert.deepEqual(versionGrantScope({ versionId: config.versionId, installationRoot: plan.installationRoot,
      installationDigest: spec.installationDigest, controllerPackageSha256: request.controllerPackage.sha256 }, request.installPlan.sha256, purpose),
    verified.scopes[purpose])
  }
  const compiler = readFileSync(at('candidate/validator-assets/trusted/ttl-compiler.mjs'), 'utf8')
  const assets = bindCurrentUserCodingTask(task, currentUserRunAutomationSchema.parse(manifest.automationPolicy),
    path.join(config.dataRoot, 'runs', task.runId), compiler).assets
  assert.equal(assets.testManifestDigest, verified.scopes.DOCKER_ENVIRONMENT.testManifestDigest)
  assert.deepEqual(assets.contract.files, deployment.validatorAssets.files)
  assert.ok(!task.initialFiles![task.project!.entry].includes('function ' + task.project!.exportName + '('))
  assert.equal(verified.release.root.sha256, request.rootSha256)
})
