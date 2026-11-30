import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { sha256Canonical as canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CURRENT_USER_TRUST, sha } from '../src/multi-agent/current-user-authority.js'
import { userGrantScopeDigest, versionGrantScope, type UserGrantPurpose, type UserGrantScope } from '../src/multi-agent/current-user-grant.js'
import { loadRunAuthorizationBinding, loadRunInput, versionInventory } from '../src/multi-agent/current-user-run-input.js'
import { runInputFixture, testSid } from './run-input-fixture.js'

const repo = fileURLToPath(new URL('../', import.meta.url))
const parent = process.env.CAUSETRAIL_RUN_INPUT_TEST_ROOT
assert.ok(parent && path.isAbsolute(parent), 'Set CAUSETRAIL_RUN_INPUT_TEST_ROOT to an isolated workspace directory')
mkdirSync(parent, { recursive: true })
const root = path.join(realpathSync(parent), 'user-grant-test-' + randomUUID())
mkdirSync(root)
process.env.CAUSETRAIL_RUN_INPUT_TEST_ROOT = root
const harness = path.join(root, 'consumer.mjs')
const candidate = process.env.CAUSETRAIL_GRANT_TEST_CANDIDATE
const keyPair = generateKeyPairSync('rsa', { modulusLength: 3072 })
const otherKey = generateKeyPairSync('rsa', { modulusLength: 3072 })
const spki = keyPair.publicKey.export({ type: 'spki', format: 'der' })
const rootSha256 = sha(spki)
const subject = { sid: testSid, integrityRid: 8192, sessionId: 1, administrator: false }
const save = (filename: string, value: unknown) => writeFileSync(filename, JSON.stringify(value))
const parse = (filename: string) => JSON.parse(readFileSync(filename, 'utf8'))
const evidence: { label: string; exit: number | null; stdout: string; stderr: string }[] = []
let failed = false
after(() => {
  const filename = process.env.CAUSETRAIL_GRANT_TEST_CAPTURE
  if (filename) writeFileSync(filename, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' })
  if (!failed) {
    assert.ok(realpathSync(root).startsWith(realpathSync(parent) + path.sep))
    rmSync(root, { recursive: true })
  }
})

const harnessSource = `
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { beginUserDockerSession, currentUserRunInputMain } from './src/multi-agent/current-user-run-entry.ts'
import { assertConsumedUserGrant, assertUserGrantUnused, consumeUserGrant, verifyUserGrant } from './src/multi-agent/current-user-grant.ts'
import { loadRunAuthorizationBinding, userDirectory } from './src/multi-agent/current-user-run-input.ts'
import { assertCurrentUserRunClaim, sha, CURRENT_USER_TRUST, createCurrentUserExecutionAuthority } from './src/multi-agent/current-user-authority.ts'
import { prepareDockerJointControllerAdmission } from './src/multi-agent/docker-coding-admission.ts'
import { createDockerJointCodingV2Host, assertDockerJointCodingV2Host } from './src/multi-agent/coding-v2-trusted-host.ts'
import { inspectTrustedDockerCandidateExecution } from './src/multi-agent/trusted-candidate-execution.ts'
import { candidateContentSha } from './src/multi-agent/real-model-coding-trial-v1.ts'
import { signFormalCodingV2 } from './src/multi-agent/coding-authorization-v2.ts'
import { createCurrentUserBoundedTrialConsent, readBoundedTrialConsent, bindTokenTrialConsent } from './src/multi-agent/trial-live-consent.ts'
import { runBudgetOperation } from './src/multi-agent/trial-run-lifecycle.ts'
import { TrialTokenBudget } from './src/multi-agent/trial-token-budget.ts'
import { sha256Canonical } from './src/integration/supervisor-contract-v1/semantics.ts'
const identity = () => ({ ...${JSON.stringify(subject)}, pid: process.pid })
const credentials = () => { if (process.env.TEST_BAD_CREDENTIAL) throw Error('TEST_ONLY_CREDENTIALS_REJECTED') }
const deps = { identity, credentials, execute: async (plan, spec, installation, input, permissions) => {
  assertCurrentUserRunClaim(installation, plan, sha256Canonical(input.task))
  assertConsumedUserGrant(permissions.docker, 'DOCKER_ENVIRONMENT', { taskId: plan.taskId, runId: plan.runId })
  const consent = createCurrentUserBoundedTrialConsent(installation, plan, input.task, input.grant, permissions.paid)
  readBoundedTrialConsent(consent, input.task, 'LIVE')
  mkdirSync(input.runRoot, { recursive: true })
  const sendGuard = bindTokenTrialConsent(consent, input.task, 'LIVE')
  let changedGrantRejected = false
  const operation = (budget) => runBudgetOperation(budget, { kind: 'COORDINATOR', name: 'PREPARE_DOCKER_JOINT_RESOURCES',
    attemptId: input.grant.attempts.A, timeoutMs: 1000, execute: async () => assertCurrentUserRunClaim(installation, plan, sha256Canonical(input.task)) })
  const budget = new TrialTokenBudget({ grant: input.grant, task: input.task, evidenceRef: 'TEST_ONLY', append: () => {} })
  await operation(budget)
  let changedReadyRejected = false
  try {
    sendGuard.assertCurrent()
    if (process.env.TEST_CHANGE_PAID) {
      const file = path.join(process.env.TEST_CHANGE_PAID, 'PAID_MODEL_CALL.json')
      const original = readFileSync(file)
      try {
        writeFileSync(file, Buffer.concat([original, Buffer.from('\\n')]))
        sendGuard.assertCurrent()
      } catch (error) {
        if (error.message !== 'USER_GRANT_INPUT_CHANGED') throw error
        changedGrantRejected = true
      } finally { writeFileSync(file, original) }
    }
    if (process.env.TEST_CHANGE_READY) {
      const args = process.argv.slice(2)
      const { binding } = loadRunAuthorizationBinding(input, args[6], args[7])
      const file = path.join(binding.sessionDirectory, 'GRANT_READY.json')
      const original = readFileSync(file)
      try {
        const changed = JSON.parse(original)
        writeFileSync(file, JSON.stringify({ ...changed, readySha256: 'a'.repeat(64) }))
        await operation(budget)
      } catch (error) {
        if (error.message !== 'USER_GUARDIAN_READY_OR_LEASE_REJECTED') throw error
        changedReadyRejected = true
      } finally { writeFileSync(file, original) }
    }
  } finally { sendGuard.close() }
  return { status: 'TEST_ONLY_GRANT_BOUNDARIES_REACHED', paid: true, docker: true, changedGrantRejected, changedReadyRejected,
    preparation: budget.snapshot().operations.map(({ name, status }) => ({ name, status })),
    firstError: budget.snapshot().firstError, providerCalls: 0, dockerCalls: 0 }
} }
const args = process.argv.slice(2)
try {
  let result
  if (args[0] === 'test-formal-host-pins') {
    const [, directory, inputFile] = args
    const { task, scope, dataRoot, deployment, candidate, nodeOptions, preloadSha256, testManifestDigest } = JSON.parse(readFileSync(inputFile))
    const grant = verifyUserGrant(directory, 'DOCKER_ENVIRONMENT', scope, { dataRoot, identity })
    consumeUserGrant(grant, 'DOCKER_ENVIRONMENT', userDirectory)
    const reviewerKeyId = 'test-host-reviewer', keys = generateKeyPairSync('ed25519'), runGrantDigest = sha('isolated fixture plan')
    const admission = prepareDockerJointControllerAdmission({ task, candidate, planDigest: candidate.planDigest, planRevision: 1,
      approvalId: 'test-approved-candidate', reviewerKeyId, reviewerPublicKeySpki: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      nodeOptions, preloadSha256, installationDigest: scope.installationDigest, runGrantDigest,
      workerDeploymentDigest: scope.workerDeploymentDigest, imageId: deployment.accessContract.imageId, testManifestDigest })
    const authorization = signFormalCodingV2(admission.request, reviewerKeyId, keys.privateKey, 'EXTERNAL_OWNER_BOUNDED_CURRENT_USER_SCOPE')
    admission.authorize(authorization)
    const validatorAssetManifest = { protocol: 'causetrail-validator-readonly-assets-v1', installationDigest: scope.installationDigest,
      directory: 'validator-assets', files: deployment.validatorAssets.files }
    const authority = createCurrentUserExecutionAuthority({ ...scope, trustModel: CURRENT_USER_TRUST, expiresAt: admission.request.expiresAt,
      authorizationId: authorization.payload.authorizationId, requestDigest: admission.request.digest, runGrantDigest,
      workerDeployment: deployment, sandbox: { backend: 'linux-docker', imageDigest: deployment.accessContract.imageId,
        configurationDigest: scope.workerDeploymentDigest }, testManifestDigest, validatorAssetManifest,
      validatorAssetManifestDigest: sha256Canonical(validatorAssetManifest), workerAssetInventoryDigest: deployment.validatorAssets.manifestDigest,
    }, () => {}, grant)
    const bound = admission.request.scope
    const postWritePins = Object.keys(candidate.files).map(file => ({ path: file, sha256: sha(candidate.files[file]) }))
    const runner = readFileSync(task.runnerPath, 'utf8')
    const options = { taskId: task.taskId, runId: task.runId, planDigest: candidate.planDigest, planRevision: 1, admission,
      workspaceRoot: path.dirname(task.runnerPath), reviewerKeyId, reviewerPublicKey: keys.publicKey, files: bound.files, budget: bound.budget,
      command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: bound.command.timeoutMs,
        maxOutputBytes: bound.command.maxOutputBytes, requiredFileSha256: postWritePins }, nodeOptions, protectedAuthority: authority }
    await assert.rejects(createDockerJointCodingV2Host({ ...options, command: { ...options.command, requiredFileSha256: postWritePins.slice(1) } }),
      /CODING_DOCKER_WRITE_FILE_PINS_REJECTED/)
    const host = await createDockerJointCodingV2Host(options)
    try {
      assertDockerJointCodingV2Host(host)
      const adapter = host.candidateExecution.adapter
      assert.deepEqual(inspectTrustedDockerCandidateExecution(adapter).filePins,
        [...postWritePins, { path: 'check.mjs', sha256: task.runnerSha256 }])
      const makeExecution = (attemptId) => adapter.bind({ taskId: task.taskId, runId: task.runId, attemptId })
      const dispatch = (snapshot) => ({ taskId: task.taskId, runId: task.runId, command: process.execPath, workingDirectory: options.workspaceRoot,
        args: ['--input-type=module', '--eval', runner], timeoutMs: bound.command.timeoutMs, maxOutputBytes: bound.command.maxOutputBytes,
        useShell: false, beforeDispatch() {}, environment: { MINICODE_CODING_FILES: JSON.stringify(snapshot) } })
      assert.equal(candidate.sha256, candidateContentSha('', candidate.files))
      await assert.rejects(makeExecution('test-tamper').execute(dispatch({ ...candidate.files, 'src/a.ts': 'wrong bytes', 'check.mjs': runner })),
        /CODING_DOCKER_SNAPSHOT_BINDING_REJECTED/)
      await assert.rejects(makeExecution('test-approved').execute(dispatch({ ...candidate.files, 'check.mjs': runner })),
        /CODING_EXECUTION_APPROVED_APPLICATION_REQUIRED/)
    } finally { await host.closeAsync() }
    result = { status: 'PASS_FORMAL_HOST_FILE_SCOPE', files: postWritePins.length, dockerCalls: 0 }
  } else if (['test-verify', 'test-consume'].includes(args[0])) {
    const [, directory, purpose, scopeFile, dataRoot] = args
    const scope = JSON.parse(readFileSync(scopeFile, 'utf8'))
    const grant = verifyUserGrant(directory, purpose, scope, { dataRoot, identity })
    assertUserGrantUnused(grant, purpose)
    if (args[0] === 'test-consume') {
      consumeUserGrant(grant, purpose, userDirectory)
      assertConsumedUserGrant(grant, purpose, scope)
    }
    result = { status: 'TEST_ONLY_GRANT_VERIFIED' }
  } else if (args[0] === 'test-guardian') {
    const launch = ['run-input-launch', ...args.slice(1)]
    const permit = beginUserDockerSession(launch, fileURLToPath(import.meta.url), deps)
    const available = !process.env.TEST_NOT_READY
    const session = permit.binding.sessionDirectory
    const scope = path.join(session, 'OUTER_SUPERVISION.json')
    const lease = path.join(session, 'GUARDIAN_LEASE.runtime')
    let pulse
    try {
      if (available) {
        mkdirSync(session, { recursive: true })
        const now = Date.now()
        const config = JSON.parse(readFileSync(permit.binding.sessionConfig.path, 'utf8'))
        writeFileSync(path.join(session, 'READY.json'), JSON.stringify({kind:'READY', taskId:config.taskId, runId:config.runId,
          ptraceReady:true, scriptSha256:config.scriptSha256, identity:{uid:config.uid}}))
        writeFileSync(scope, JSON.stringify({schema:'causetrail.outer-supervision.v1',taskId:config.taskId,runId:config.runId,
          startedUnixMs:now,deadlineUnixMs:now+3600000,outerMs:3600000,runMs:2700000,cleanupReserveMs:300000}))
        const heartbeat = () => (process.hrtime.bigint() / 1000000n).toString().padStart(13, '0')
        writeFileSync(lease, heartbeat(), { flag: 'wx' })
        permit.markReady()
        pulse = setInterval(() => writeFileSync(lease, heartbeat(), { flag: 'r+' }), 25)
      }
      const child = spawn(process.execPath, [process.argv[1], ...launch], { windowsHide:true, stdio:['ignore','inherit','inherit'],
        env:{...process.env, ...(available ? {CAUSETRAIL_SUPERVISION_SCOPE:scope,CAUSETRAIL_SUPERVISION_SCOPE_SHA256:sha(readFileSync(scope))} : {})} })
      const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
      process.exitCode = code ?? 1
    } finally { clearInterval(pulse); permit.close() }
  } else {
    result = await currentUserRunInputMain(args, deps)
  }
  if (result) console.log(JSON.stringify(result))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
`
before(async () => {
  await build({ stdin: { contents: harnessSource, resolveDir: repo, sourcefile: 'isolated-user-grant-consumer.ts', loader: 'ts' },
    outfile: harness, platform: 'node', target: 'node20', bundle: true, format: 'esm',
    define: { CAUSETRAIL_USER_GRANT_ROOT: JSON.stringify({ ownerSid: testSid, spkiBase64: spki.toString('base64') }) },
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' } })
})
function env(localAppData: string, extra: NodeJS.ProcessEnv = {}) {
  return { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, LOCALAPPDATA: localAppData, ...extra }
}
function invoke(label: string, args: string[], localAppData = root, executable = process.execPath, entry = harness, extra = {}) {
  const result = spawnSync(executable, [entry, ...args], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: env(localAppData, extra) })
  evidence.push({ label, exit: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' })
  assert.ifError(result.error)
  return result
}
function matched(result: ReturnType<typeof invoke>, expected: RegExp, code = 1) {
  if (result.status !== code || !expected.test((code ? result.stderr : result.stdout) ?? '')) failed = true
  assert.equal(result.status, code, result.stderr ?? '')
  assert.match((code ? result.stderr : result.stdout) ?? '', expected)
}
type Choice = { grantId: string; purpose: UserGrantPurpose; scopeSha256: string }
function stage(directory: string, scopes: Partial<Record<UserGrantPurpose, UserGrantScope>>) {
  mkdirSync(directory, { recursive: true })
  const choices = Object.entries(scopes).map(([purpose, scope]) => ({ grantId: randomUUID(),
    purpose: purpose as UserGrantPurpose, scopeSha256: userGrantScopeDigest(scope!) }))
  const decisionPath = path.join(directory, 'OWNER_DECISION.json')
  save(decisionPath, { schema: 'causetrail.user-owner-decision.v1', ownerSid: testSid, choices })
  const grant = (choice: Choice, changes: object = {}, signer = keyPair.privateKey) => {
    const payload = Buffer.from(JSON.stringify({ ...choice, schema: 'causetrail.user-grant.v1', subject, maximumUses: 1,
      ownerDecisionSha256: sha(readFileSync(decisionPath)), issuedAt: new Date(Date.now() - 60000).toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(), ...changes }))
    const envelope = { schema: 'causetrail.user-grant-envelope.v1', rootSha256,
      payloadBase64: payload.toString('base64'), signatureBase64: sign('sha256', payload, signer).toString('base64') }
    save(path.join(directory, choice.purpose + '.json'), envelope)
    return envelope
  }
  for (const choice of choices) grant(choice)
  return { directory, choices, grant, decisionPath }
}
const testScope: UserGrantScope = { versionId: 'fixture', installationRoot: path.join(root, 'install'),
  installationDigest: sha('fixture install'), controllerPackageSha256: sha('fixture package'),
  taskId: 'TEST_ONLY', runId: '1'.repeat(32), attemptId: 'fixture-attempt' }
test('actual formal Host binds post-write file pins and checks the approved project snapshot', () => {
  const initialFiles = { 'src/a.ts': 'export const start = 0', 'src/b.ts': 'export const before = 1' }
  const f = runInputFixture({ project: { protocol: 'causetrail-generic-ts-validator-v1', entry: 'src/a.ts', exportName: 'label',
    cases: [{ name: 'empty', args: [0], expected: 'empty' }] }, initialFiles, compiler: '// fixture', objective: 'Pin the fixed post-write project' })
  const parsed = f.load()
  const { task, assets, runner } = parsed
  parsed.close()
  for (const [name, value] of Object.entries(initialFiles)) f.put(path.join(path.dirname(task.runnerPath), name), value)
  f.put(task.runnerPath, runner)
  const files = { 'src/a.ts': 'export function label() { return "empty" }', 'src/b.ts': 'export const after = 2' }
  const candidate = { files, source: JSON.stringify(files), sha256: sha(JSON.stringify(Object.entries(files))),
    taskDigest: canonical(task), planDigest: sha('fixture plan'), responseText: JSON.stringify({ files }) }
  const scope = { ...testScope, taskId: task.taskId, runId: task.runId, workerDeploymentDigest: canonical(f.worker) }
  const directory = path.join(root, 'formal-host-grant')
  stage(directory, { DOCKER_ENVIRONMENT: scope })
  const input = path.join(directory, 'fixture.json'), preload = fileURLToPath(new URL('coding-v2-network-guard.mjs', import.meta.url))
  const nodeOptions = '--import=' + new URL('coding-v2-network-guard.mjs', import.meta.url).href
  save(input, { task, scope, dataRoot: f.dataRoot, deployment: f.worker, candidate, nodeOptions, preloadSha256: sha(readFileSync(preload)),
    testManifestDigest: assets.testManifestDigest })
  matched(invoke('actual-formal-host', ['test-formal-host-pins', directory, input], f.localAppData), /PASS_FORMAL_HOST_FILE_SCOPE/, 0)
})
function verifier(name: string, operation = 'TASK_START' as UserGrantPurpose) {
  const directory = path.join(root, name), f = stage(directory, { [operation]: testScope })
  const scopeFile = path.join(directory, 'scope.json'), dataRoot = path.join(directory, 'data')
  save(scopeFile, testScope)
  const args = (mode = 'test-verify') => [mode, directory, operation, scopeFile, dataRoot]
  return { ...f, scopeFile, args }
}
test('actual verifier accepts an exact signature and performs one exclusive consumption', () => {
  const v = verifier('positive')
  matched(invoke('accepted', v.args('test-consume')), /TEST_ONLY_GRANT_VERIFIED/, 0)
  matched(invoke('repeat', v.args('test-consume')), /USER_GRANT_ALREADY_CONSUMED/)
})
for (const [name, modify, matcher] of [
  ['wrong-purpose', { purpose: 'INSTALL' }, /USER_GRANT_PURPOSE_REJECTED/],
  ['wrong-task-run', { scopeSha256: canonical({ ...testScope, taskId: 'OTHER', runId: '2'.repeat(32) }) }, /USER_GRANT_SCOPE_REJECTED/],
  ['wrong-digest', { scopeSha256: canonical({ ...testScope, controllerPackageSha256: sha('other') }) }, /USER_GRANT_SCOPE_REJECTED/],
  ['wrong-identity', { subject: { ...subject, sid: testSid.replace('3802484063', '123') } }, /USER_GRANT_OWNER_DECISION_REJECTED/],
  ['wrong-session', { subject: { ...subject, sessionId: 2 } }, /USER_GRANT_PAYLOAD_REJECTED/],
  ['administrator', { subject: { ...subject, administrator: true } }, /USER_GRANT_PAYLOAD_REJECTED/],
  ['expired', { issuedAt: '2020-01-01T01:00:00.000Z', expiresAt: '2020-01-01T02:00:00.000Z' }, /USER_GRANT_WINDOW_REJECTED/],
  ['use-count', { maximumUses: 2 }, /USER_GRANT_PAYLOAD_REJECTED/],
  ['missing-field', { grantId: undefined }, /USER_GRANT_PAYLOAD_REJECTED/],
  ['unknown-field', { other: true }, /USER_GRANT_PAYLOAD_REJECTED/],
  ['unknown-purpose', { purpose: 'UNKNOWN' }, /USER_GRANT_PAYLOAD_REJECTED/],
] as const) {
  test('actual verifier rejects ' + name, () => {
    const v = verifier(name)
    v.grant(v.choices[0], modify)
    matched(invoke(name, v.args()), matcher)
  })
}
test('self-signed envelope, foreign root and Owner text each fail closed', () => {
  const f = verifier('untrusted')
  const file = path.join(f.directory, 'TASK_START.json')
  const untrusted = f.grant(f.choices[0], {}, otherKey.privateKey)
  matched(invoke('self-signed', f.args()), /USER_GRANT_SIGNATURE_REJECTED/)
  save(file, { ...untrusted, rootSha256: sha(otherKey.publicKey.export({ type: 'spki', format: 'der' })) })
  matched(invoke('foreign-root', f.args()), /USER_GRANT_TRUST_ROOT_MISMATCH/)
  save(file, { ...untrusted, key: 'caller-selected' })
  matched(invoke('untrusted-envelope-key', f.args()), /USER_GRANT_ENVELOPE_REJECTED/)
  rmSync(file)
  writeFileSync(f.decisionPath, 'Owner approves the task')
  matched(invoke('text-only', f.args()), /USER_GRANT_ENVELOPE_REQUIRED/)
})
test('signed bytes and Owner decision are verified independently', () => {
  const f = verifier('byte-integrity')
  const file = path.join(f.directory, 'TASK_START.json')
  const signed = f.grant(f.choices[0])
  save(file, { ...signed, payloadBase64: Buffer.from(Buffer.from(signed.payloadBase64, 'base64').toString() + '\n').toString('base64') })
  matched(invoke('changed-signed-bytes', f.args()), /USER_GRANT_SIGNATURE_REJECTED/)
  save(file, signed)
  writeFileSync(f.decisionPath, readFileSync(f.decisionPath, 'utf8') + '\n')
  matched(invoke('changed-owner-decision', f.args()), /USER_GRANT_OWNER_DECISION_HASH_REJECTED/)
})
test('concurrent Consumers can create one receipt', async () => {
  const v = verifier('concurrent')
  const invokeRace = () => new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [harness, ...v.args('test-consume')], { env: env(root), windowsHide: true })
    let stdout = '', stderr = ''
    child.stdout.on('data', data => { stdout += data })
    child.stderr.on('data', data => { stderr += data })
    child.once('error', reject)
    child.once('close', exit => { evidence.push({ label: 'concurrent-consume', exit, stdout, stderr }); resolve(exit) })
  })
  assert.deepEqual((await Promise.all([invokeRace(), invokeRace()])).sort(), [0, 1])
  assert.ok(evidence.some(row => row.label === 'concurrent-consume' && /USER_GRANT_ALREADY_CONSUMED/.test(row.stderr)))
})
test('actual frozen candidate direct CLI rejects legacy and old unsigned arities', () => {
  assert.ok(candidate && path.isAbsolute(candidate))
  for (const [mode, count, error] of [
    ['launch', 5, /USER_LEGACY_MUTATING_MODE_DISABLED/], ['run', 5, /USER_LEGACY_MUTATING_MODE_DISABLED/],
    ['version-install', 5, /USER_RUN_INPUT_ARGUMENTS_REQUIRED/], ['version-finalize', 5, /USER_RUN_INPUT_ARGUMENTS_REQUIRED/],
    ['run-input-launch', 5, /USER_RUN_INPUT_ARGUMENTS_REQUIRED/], ['run-input-guardian', 5, /USER_GUARDIAN_AUTHORIZATION_ARGUMENTS_REQUIRED/],
  ] as const) matched(invoke('direct-' + mode, [mode, ...Array(count - 1).fill('unused')], root, process.execPath, candidate), error)
})
function installation(success: boolean) {
  const f = runInputFixture()
  const source = path.join(f.root, 'candidate')
  assert.ok(realpathSync(f.installationRoot).startsWith(realpathSync(f.root) + path.sep))
  assert.ok(!existsSync(source) && path.dirname(source) === f.root)
  renameSync(f.installationRoot, source)
  rmSync(f.acceptedPath)
  rmdirSync(path.dirname(f.acceptedPath))
  copyFileSync(harness, path.join(source, 'controller.mjs'))
  if (success) copyFileSync(process.execPath, path.join(source, 'node.exe'))
  const deployment = { ...f.worker, independentObservation: { scriptPath: '/home/test/observer.py', scriptSha256: sha('test-script') } }
  save(path.join(source, 'worker.json'), deployment)
  for (const pin of f.spec.files) {
    const bytes = readFileSync(path.join(source, pin.path))
    Object.assign(pin, { bytes: bytes.length, sha256: sha(bytes) })
  }
  f.spec.installationDigest = canonical(versionInventory(f.plan, f.spec))
  save(f.controllerPackagePath, f.spec)
  const controllerPackageSha256 = sha(readFileSync(f.controllerPackagePath))
  f.manifest.controllerPackageSha256 = controllerPackageSha256
  f.manifest.admissionTaskGrant.installationDigest = f.spec.installationDigest
  f.freeze()
  const installPlanPath = path.join(f.root, 'VERSION_INSTALL_PLAN.json')
  save(installPlanPath, { schema: 'causetrail.current-user.version-install.v1', trustModel: CURRENT_USER_TRUST,
    ownerSid: testSid, versionId: f.plan.versionId, installationRoot: f.installationRoot, dataRoot: f.dataRoot,
    issuedAt: f.plan.issuedAt, expiresAt: f.plan.expiresAt, maximumUses: 1, automaticRetries: 0, controllerPackageSha256,
    purposes: ['USER_VERSION_INSTALL', 'USER_VERSION_INDEPENDENT_ACCEPT'] })
  const installPlanSha = sha(readFileSync(installPlanPath))
  const scope = { versionId: f.plan.versionId, installationRoot: f.installationRoot,
    installationDigest: f.spec.installationDigest, controllerPackageSha256 }
  const a = stage(path.join(f.root, 'install-grants'), { INSTALL: versionGrantScope(scope, installPlanSha, 'INSTALL'),
    FINALIZE: versionGrantScope(scope, installPlanSha, 'FINALIZE') })
  const args = (mode: string) => [mode, installPlanPath, installPlanSha, f.controllerPackagePath, controllerPackageSha256, a.directory]
  const installedNode = path.join(f.installationRoot, 'node.exe'), installedEntry = path.join(f.installationRoot, 'controller.mjs')
  return { ...f, a, args, deployment, controllerPackageSha256, installedNode, installedEntry,
    launch: (label: string, argv: string[], extra = {}) => invoke(label, argv, f.localAppData, installedNode, installedEntry, extra) }
}
test('Inspector failure preserves install consumption and produces zero acceptance records', () => {
  const f = installation(false)
  matched(invoke('failed-inspector', f.args('version-install'), f.localAppData), /USER_VERSION_INSPECTOR_NOT_CONFIRMED/)
  assert.equal(existsSync(f.acceptedPath), false)
  assert.equal(parse(path.join(f.dataRoot, 'logs', 'version-install-' + f.plan.versionId, 'first-failure.json')).retryAllowed, false)
  matched(invoke('cannot-reinstall', f.args('version-install'), f.localAppData), /USER_VERSION_ALREADY_INSTALLED/)
})

test('actual install, inspector, finalize, Run launch and Guardian consumption use distinct grants', () => {
  const f = installation(true)
  matched(invoke('install', f.args('version-install'), f.localAppData), /USER_VERSION_PENDING_FINALIZE/, 0)
  assert.equal(existsSync(f.acceptedPath), false)
  const finalizeFile = path.join(f.a.directory, 'FINALIZE.json'), finalizeBytes = readFileSync(finalizeFile)
  copyFileSync(path.join(f.a.directory, 'INSTALL.json'), finalizeFile)
  matched(f.launch('install-is-not-finalize', f.args('version-finalize')), /USER_GRANT_PURPOSE_REJECTED/)
  assert.equal(existsSync(f.acceptedPath), false)
  writeFileSync(finalizeFile, finalizeBytes)
  matched(f.launch('finalize', f.args('version-finalize')), /USER_VERSION_READBACK_ACCEPTED/, 0)
  assert.equal(parse(f.acceptedPath).grantProof.finalize.purpose, 'FINALIZE')
  matched(f.launch('repeat-finalize', f.args('version-finalize')), /USER_GRANT_ALREADY_CONSUMED/)

  const observationRoot = path.join(f.root, 'observer')
  mkdirSync(observationRoot)
  const pin = (name: string, value: string) => {
    const filename = path.join(observationRoot, name)
    writeFileSync(filename, value)
    return { path: filename, sha256: sha(value) }
  }
  const sessionDirectory = path.join(observationRoot, 'test-session')
  const sessionConfig = pin('test-config.json', JSON.stringify({ schema: 'causetrail.cross-domain-observer.v1', uid: 1000,
    taskId: f.task.taskId, runId: f.task.runId, deployment: f.deployment,
    scriptSha256: f.deployment.independentObservation.scriptSha256, leaseMs: 5000, timeoutMs: 3600000 }))
  const predecessor = pin('OLD_ATTEMPT.json', JSON.stringify({ runId: f.task.runId, attemptId: 'historic', automaticRetries: 0 }))
  const binding = { schema: 'causetrail.current-user.run-authorization-binding.v1', taskId: f.task.taskId, runId: f.task.runId,
    manifestSha256: f.options().manifestSha256, controllerPackageSha256: f.controllerPackageSha256,
    attemptId: 'test-recovery', predecessor, sessionDirectory, sessionConfig, guardian: pin('guardian.mjs', '// TEST_ONLY'),
    observer: { sessionModule: pin('Cross-Domain-Guardian.mjs', '// TEST_ONLY'),
      captureModule: pin('Capture-Observed-Run.mjs', '// TEST_ONLY'), verifierModule: pin('Verify-Cross-Domain.mjs', '// TEST_ONLY'),
      windowsBinary: pin('observer.exe', 'TEST_ONLY'), windowsDirectory: path.join(observationRoot, 'windows'), workingDirectory: observationRoot },
    fixedAssets: [pin('Capture-Run.mjs', '// TEST_ONLY')] }
  const bindingPath = path.join(observationRoot, 'RUN_AUTHORIZATION_BINDING.json')
  save(bindingPath, { ...binding, attemptId: 'historic' })
  const input = loadRunInput({ ...f.options(), controllerPackageSha256: f.controllerPackageSha256 })
  let authorization: ReturnType<typeof loadRunAuthorizationBinding>
  try {
    assert.throws(() => loadRunAuthorizationBinding(input, bindingPath, sha(readFileSync(bindingPath))), /USER_PREDECESSOR_ATTEMPT_REJECTED/)
    save(bindingPath, binding)
    authorization = loadRunAuthorizationBinding(input, bindingPath, sha(readFileSync(bindingPath)))
  } finally { input.close() }
  const grants = stage(path.join(f.root, 'run-grants'), authorization.scopes)
  const runArgs = [f.manifestPath, binding.manifestSha256, f.controllerPackagePath, f.controllerPackageSha256,
    grants.directory, bindingPath, authorization.sha256]
  const claim = path.join(f.dataRoot, 'config', 'claims', f.task.runId + '.json')
  const mirrored = (purpose: 'PAID_MODEL_CALL' | 'DOCKER_ENVIRONMENT') => {
    const file = path.join(grants.directory, purpose + '.json'), bytes = readFileSync(file)
    copyFileSync(path.join(grants.directory, 'TASK_START.json'), file)
    matched(f.launch('task-is-not-' + purpose, ['test-guardian', ...runArgs]), /USER_GRANT_PURPOSE_REJECTED/)
    assert.equal(existsSync(claim), false)
    writeFileSync(file, bytes)
  }
  mirrored('PAID_MODEL_CALL')
  mirrored('DOCKER_ENVIRONMENT')
  matched(f.launch('credential-stop', ['test-guardian', ...runArgs], { TEST_BAD_CREDENTIAL: '1' }), /TEST_ONLY_CREDENTIALS_REJECTED/)
  matched(f.launch('no-guardian', ['run-input-launch', ...runArgs]), /ENOENT/)
  assert.equal(existsSync(claim), false)
  const attempt = path.join(f.dataRoot, 'config', 'execution-attempts', f.task.runId, binding.attemptId + '.json')
  assert.equal(existsSync(attempt), false)
  const run = f.launch('run-with-independent-grants', ['test-guardian', ...runArgs], { TEST_CHANGE_PAID: grants.directory, TEST_CHANGE_READY: '1' })
  matched(run, /TEST_ONLY_GRANT_BOUNDARIES_REACHED/, 0)
  const observed = JSON.parse(run.stdout ?? '')
  assert.equal(observed.changedGrantRejected, true)
  assert.equal(observed.changedReadyRejected, true)
  assert.deepEqual(observed.preparation, [{ name: 'PREPARE_DOCKER_JOINT_RESOURCES', status: 'SUCCEEDED' },
    { name: 'PREPARE_DOCKER_JOINT_RESOURCES', status: 'FAILED' }])
  assert.equal(observed.firstError.code, 'USER_GUARDIAN_READY_OR_LEASE_REJECTED')
  assert.equal(parse(claim).attemptId, binding.attemptId)
  assert.equal(parse(claim).task.purpose, 'TASK_START')
  assert.equal(parse(claim).paid.purpose, 'PAID_MODEL_CALL')
  assert.equal(parse(claim).docker.purpose, 'DOCKER_ENVIRONMENT')
  assert.equal(sha(readFileSync(predecessor.path)), predecessor.sha256)
  matched(f.launch('repeat-run', ['test-guardian', ...runArgs]), /USER_RUN_INPUT_CLAIM_ALREADY_CONSUMED/)
})
