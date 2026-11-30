import assert from 'node:assert/strict'
import { build, version as esbuildVersion } from 'esbuild'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, lstatSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const projectRoot = path.dirname(source), outputs = path.join(projectRoot, 'outputs')
const history = path.join(outputs, 'causetrail-linux-observer-terminal-wait-20261122-01')
const v3 = path.join(outputs, 'causetrail-p2-2-candidate-v3')
const [output, mode, experimentPack, ...extra] = process.argv.slice(2)
const repairRun = mode === '--e3-repair'
const ordinaryRun = mode === '--workbench'
const reuseVersion = mode === '--e3-reuse' || repairRun || ordinaryRun
assert.ok(output && !extra.length && Boolean(experimentPack) === reuseVersion && path.dirname(output) === outputs && /^causetrail-p2-[23]-final-[a-z0-9-]+$/.test(path.basename(output)))
const successor = path.basename(output).startsWith('causetrail-p2-3-')
const background = mode === '--background' || reuseVersion
const candidateReceiptRepair = mode === '--candidate-receipt' || background
const multifileHost = mode === '--multifile-host' || candidateReceiptRepair
const executorCompatibility = mode === '--executor-response-contract' || multifileHost
assert.ok(mode === undefined || (successor && executorCompatibility))
const predecessor = path.join(outputs, candidateReceiptRepair ? 'causetrail-p2-3-final-20261127-03'
  : multifileHost ? 'causetrail-p2-3-final-20261127-02'
  : executorCompatibility ? 'causetrail-p2-3-final-20261127-01' : 'causetrail-p2-2-final-20261127-03')
const tokenLimit = successor ? 500000 : 221056
assert.equal(realpathSync(outputs), outputs)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const ordered = value => Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value
const digest = value => sha(JSON.stringify(ordered(value)))
const read = filename => JSON.parse(readFileSync(filename, 'utf8'))
const pin = (filename, expected) => {
  const stat = lstatSync(filename)
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && realpathSync(filename) === filename, filename)
  const bytes = readFileSync(filename)
  assert.equal(bytes.length, stat.size, filename)
  const row = { path: filename, bytes: bytes.length, sha256: sha(bytes) }
  if (expected) assert.equal(row.sha256, expected, filename)
  return row
}
const write = (filename, content) => {
  mkdirSync(path.dirname(filename), { recursive: true })
  writeFileSync(filename, content, { flag: 'wx' })
  return pin(filename)
}
const save = (filename, value) => write(filename, JSON.stringify(value, null, 2) + '\n')
const copy = (from, to, expected) => {
  const input = pin(from, expected)
  const out = write(to, readFileSync(from))
  assert.equal(out.sha256, input.sha256)
  return out
}
const at = name => path.join(output, name)
const old = name => path.join(history, name)
const original = name => path.join(v3, name)
const req = name => at(path.join('grant-request', name))
const runFile = name => req(path.join('run-input', name))
const windowsToWsl = filename => '/mnt/' + filename[0].toLowerCase() + '/' + filename.slice(3).replaceAll('\\', '/')
const short = ({ path, sha256 }) => ({ path, sha256 })
const historicalPins = {
  'HANDOFF_INPUTS.json': 'ee4af60a25d04260257786ab1986f7f44564b54f592a34e02bd137802dc05661',
  'Handoff-Common.mjs': '900ce58554409b381664edc0a7af35e96070288d75a453285d4ef2111d38360b',
  'Owner-Grant-Signer.mjs': '82044cb57192c11de12a40b6a0ab801ccae348b32c0e360e7c509cda98cc490c',
  'Owner-Custody-Binding.mjs': 'f0971c1b6b33ea9a25267b6df2f05ec5eee8728b6327d8087006b25fa0430313',
  'Owner-Approval.mjs': '7e0694a4bea1a1e8ea89a0769a206a6cd49158d17e9e9961527136c5d7c6c602',
  'Frozen-Run-Dispatch.mjs': '6d6fd4fd1d461eb193071bb03144b772e930cc369076207f380dfd95054199a3',
  'Run-Readback.mjs': '98e9a8b69cd47f134017b97f6b48159a9fedf966232e47bde27c52d9d6b39d6a',
  'grant-request/TLS_PRECLAIM_CONTRACT.json': 'eeb6107d832e0525e663dd47fc5b21c12ad44fb270590d214a8c7fe7a70873aa',
}
for (const [name, hash] of Object.entries(historicalPins)) pin(old(name), hash)
const historical = read(old('HANDOFF_INPUTS.json'))
const controller = pin(original('candidate/controller.mjs'), '82da0737afccc9c1d6a06ce3d32e5e4bfc6daa57beb9976b2274d1fbddcc593c')
const previousAudit = pin(original('P2-2_AUDIT_BUNDLE.zip'), '69f4debda9e646d108567f957b47d1ef74ef025f74b567a2d88f2844692679fc')
// Reapply the one native environment entry proven by the V2 repair. The
// Controller's bundled JavaScript is otherwise byte-for-byte the reviewed v3.
const controllerText = readFileSync(controller.path, 'utf8')
assert.equal(sha(Buffer.from(controllerText)), controller.sha256)
const nativeIdentity = controllerText.indexOf('function currentUserIdentity() {')
const identityEnd = controllerText.indexOf('\nfunction runtimeDependencies()', nativeIdentity)
const oldEnvironment = 'env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }'
const newEnvironment = 'env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATHEXT: ".EXE" }'
const identity = controllerText.slice(nativeIdentity, identityEnd)
assert.ok(nativeIdentity > 0 && identityEnd > nativeIdentity && identity.split(oldEnvironment).length === 2
  && identity.includes('USER_TOKEN_INTEGRITY_UNKNOWN') && identity.includes('CURRENT_USER_MEDIUM_IDENTITY_REQUIRED'))
let candidateBytes = Buffer.from(controllerText.slice(0, nativeIdentity)
  + identity.replace(oldEnvironment, newEnvironment) + controllerText.slice(identityEnd))
const publicKey = pin(historical.rootActivation.publicDer.path, historical.rootActivation.publicDer.sha256)
const embedded = /define_CAUSETRAIL_USER_GRANT_ROOT_default = \{ ownerSid: "([^"]+)", spkiBase64: "([^"]+)" \}/.exec(controllerText)
assert.equal(embedded?.[1], historical.subject.sid)
const der = Buffer.from(embedded[2], 'base64')
assert.equal(sha(der), publicKey.sha256)
assert.equal(createPublicKey({ key: der, format: 'der', type: 'spki' }).asymmetricKeyDetails.modulusLength, 3072)
const failureEvidence = executorCompatibility ? pin(path.join(outputs, 'causetrail-p2-3-executor-evidence-20261127-01/ACTUAL_FAILURE_READBACK.json'),
  '747b2efb5f1aae66b483d3cb221a974225e9a854a3fbe012e461b58b05f299a5') : undefined
const captured = failureEvidence && read(failureEvidence.path)
const hostFailureEvidence = multifileHost ? pin(path.join(outputs, 'causetrail-p2-3-multifile-evidence-20261127-01/ACTUAL_FAILURE_READBACK.json'),
  'c5fc48cac9937f6ef41e554d521c8ba12b1553235faab4afbc7e61e1e9e36a58') : undefined
const v1Ledger = captured && captured.anchors.find(row => row.path.includes('CauseTrail-Baselines'))
const baselineExecutorLedger = v1Ledger && pin(v1Ledger.path, v1Ledger.sha256)
let successorBuild, priorWorker, priorFailure, priorAcceptance
if (successor) {
  const review = pin(original('BUILD_PROVENANCE.json'), '1ccbd0673f1e3e86474b99e0478082ea01161aa0bfb97b43978cbfa3aaf7a5af')
  const baseBuild = read(review.path)
  const predecessorBuild = executorCompatibility ? pin(path.join(predecessor, 'CONTROLLER_BUILD.json'), multifileHost
    ? (candidateReceiptRepair ? '9b5effe282a440c20e54fb2158b4c8d5808529bad1d8f68b5f58cdb519993837'
      : 'edbdd6292c679b6ceb83e58011fb3bf66e380fa4b776b890a5cd842a1b5ab608')
    : 'b532a0195cf06caf20f2d54245894efce1173eac67fff4b34c65c8f195f57dbf') : undefined
  const baseInputs = new Map((predecessorBuild ? read(predecessorBuild.path) : baseBuild).inputs.map(row => [row.path, row.sha256]))
  const changedModules = new Set((candidateReceiptRepair ? [
    'trusted-candidate-execution.ts', 'trial-coding-application-session.ts', 'trial-step-diagnostics.ts', '../web/fault-context.ts',
  ] : multifileHost ? ['coding-v2-trusted-host.ts', 'coding-workspace-tools.ts', 'trusted-candidate-execution.ts']
    : executorCompatibility ? [
    'current-user-run-input.ts', 'real-model-coding-trial-v1.ts', 'trial-provider-endpoints.ts', 'trial-token-budget.ts', 'trial-token-contract.ts',
  ] : [
    'current-user-authority.ts', 'current-user-controller-entry.ts', 'current-user-run-input.ts', 'docker-joint-automation.ts',
    'real-model-coding-trial-v1.ts', 'trial-coding-application-session.ts', 'trial-token-budget.ts', 'trial-token-contract.ts',
  ]).map(name => path.join(source, 'src/multi-agent', name)))
  const inputs = new Map(), entry = path.join(source, baseBuild.entry)
  assert.equal(esbuildVersion, baseBuild.esbuildVersion)
  const compiled = await build({ entryPoints: [entry], absWorkingDir: source, bundle: true, platform: 'node', target: 'node20',
    format: 'esm', write: false, metafile: true, logLevel: 'silent', outfile: at('candidate/controller.mjs'),
    define: { CAUSETRAIL_USER_GRANT_ROOT: JSON.stringify({ ownerSid: historical.subject.sid, spkiBase64: embedded[2] }) },
    banner: { js: 'import {createRequire as userRequire} from "node:module";const require=userRequire(import.meta.url);' },
    plugins: [{ name: 'verify-reviewed-build-inputs', setup(builder) {
      builder.onLoad({ filter: /\.(?:[cm]?js|tsx?|json)$/ }, selected => {
        const bytes = readFileSync(selected.path), reviewedSha256 = baseInputs.get(selected.path)
        const changed = changedModules.has(selected.path), sha256 = sha(bytes)
        assert.ok(reviewedSha256 && (changed || reviewedSha256 === sha256), 'UNREVIEWED_CONTROLLER_INPUT: ' + selected.path)
        inputs.set(selected.path, { path: selected.path, bytes: bytes.length, sha256, reviewedSha256 })
        const extension = path.extname(selected.path).slice(1)
        return { contents: bytes, loader: ['ts', 'tsx', 'json'].includes(extension) ? extension : 'js' }
      })
    } }] })
  const external = Object.values(compiled.metafile.outputs).flatMap(item => item.imports.map(value => value.path))
  assert.ok(compiled.outputFiles.length === 1 && external.every(isBuiltin))
  assert.deepEqual(Object.keys(compiled.metafile.inputs).sort(), Object.keys(baseBuild.metafile.inputs).sort())
  for (const input of inputs.values()) pin(input.path, input.sha256)
  priorWorker = pin(path.join(predecessor, 'candidate/worker.json'), '63074a0f49f9818093bb732a8055f18e970b8a4b2296c18d53dbf4d45bbecae5')
  priorFailure = pin(path.join(predecessor, 'owner-workflow-evidence/RUN_READBACK.json'), candidateReceiptRepair
    ? 'ddc8cb313bc5480bac29a862b0f790700dfcb63814d52e50f136a7efb8c34735' : multifileHost
      ? '7f4f78f2141d409fddc3b09c8b12a0356c19479705564e0e43ab045665228cbd' : executorCompatibility
    ? 'f2bafa2a7654f7b93706d2d2bf3468b704ddb1e4912ffb6297544b4cfb6e05f9' : 'bd672e4bff5ad77411e2da9f82876ee5a151b221e03a2b79efe860e7ac9f8455')
  priorAcceptance = pin(path.join(predecessor, 'handoff-logs/version-finalize/stdout.raw.log'),
    candidateReceiptRepair ? '8f83553cdca9813cc79b20a08fb48ef7c5f29984073aad0f4e9d79171f57b3ff'
      : multifileHost ? 'b4eb4ba7798887c819f441bf7f381d85d0954120e67d77c881141b18c7730b3e'
      : executorCompatibility ? '669b3bc9b533c25001e99fe6d7c5865a3ea7ec23116c584c8cf447b22a12d694' : 'a2ab6dc68c62df6625776ff28b4a01de0ad63233c59e14450a40ca90d4f82cc5')
  assert.equal(read(priorFailure.path).firstProviderError,
    candidateReceiptRepair ? 'TRIAL_COORDINATOR_REJECTED' : multifileHost ? 'TRIAL_TOOL_RESULT_UNKNOWN'
      : executorCompatibility ? 'TRIAL_TOKEN_USAGE_UNKNOWN' : 'TRIAL_TOKEN_USAGE_EXCEEDS_RESERVATION')
  const accepted = read(priorAcceptance.path)
  assert.equal(accepted.status, 'USER_VERSION_READBACK_ACCEPTED')
  pin(path.join(accepted.installationRoot, 'worker.json'), priorWorker.sha256)
  candidateBytes = Buffer.from(compiled.outputFiles[0].contents)
  successorBuild = { entry, esbuildVersion, nodeVersion: process.version, reviewedBuild: review, inputs: [...inputs.values()],
    changedInputs: [...inputs.values()].filter(row => row.sha256 !== row.reviewedSha256), externalImports: [...new Set(external)].sort(),
    ...(predecessorBuild && { predecessorBuild, failureEvidence, baselineExecutorLedger }), ...(hostFailureEvidence && { hostFailureEvidence }),
    priorWorker, priorFailure, priorAcceptance, controllerSha256: sha(candidateBytes), deployed: false }
}
const fixture = pin(path.join(outputs, 'causetrail-p1-productization', 'p1-2b-codex-evidence', 'fixtures', 'run-input-test-utA4HJ',
  'input', 'run-input', 'task.json'))
const starter = read(fixture.path), prototype = read(original('run-input/task.json'))
assert.equal(digest(prototype.project), digest(starter.project))
assert.deepEqual(prototype.manifest, Object.keys(starter.initialFiles).sort())
assert.ok(!new RegExp('export\\s+function\\s+' + prototype.project.exportName + '\\b').test(starter.initialFiles[prototype.project.entry]))

const runId = randomUUID().replaceAll('-', ''), taskId = 'CAUSETRAIL_USER_PROXY_' + runId
const phase = executorCompatibility ? 'p2-3-exec' : successor ? 'p2-3' : 'p2-2'
const acceptedRoot = path.join(outputs, 'causetrail-p2-3-final-20261127-07')
const acceptedInputs = reuseVersion ? read(path.join(acceptedRoot, 'HANDOFF_INPUTS.json')) : undefined
const attemptId = phase + '-production-' + runId.slice(0, 12), versionId = acceptedInputs?.versionId ?? 'user-' + phase + '-' + runId.slice(0, 12)
const dataRoot = historical.dataRoot, installationRoot = path.join(path.dirname(historical.installationRoot), versionId)
const runRoot = path.join(dataRoot, 'runs', runId), evidence = at('attempt-evidence')
const issued = Date.now(), times = { issuedAt: new Date(issued).toISOString(), expiresAt: new Date(issued + 28800000).toISOString() }
const oldSpec = read(original('CONTROLLER_PACKAGE.json'))
const acceptedVersion = reuseVersion ? pin(path.join(dataRoot, 'config', 'versions', versionId, 'accepted.json'),
  'ce39674d74c1fb2ad4bfeec9132adfb9328006bedc9839038664a61e7bfdcdc2') : undefined
const deployment = read(priorWorker?.path ?? original('candidate/worker.json'))
const oldAssetsRoot = deployment.validatorAssets.root
if (!successor) {
  deployment.validatorAssets.root = '/home/zrj/causetrail/' + versionId + '/validator-assets'
  deployment.validatorAssets.manifestDigest = digest({ root: deployment.validatorAssets.root, files: deployment.validatorAssets.files })
  deployment.independentObservation = { scriptPath: windowsToWsl(historical.observer.linuxScript.path), scriptSha256: historical.observer.linuxScript.sha256 }
}
assert.equal(deployment.accessContract.linuxUser, 'zrj')
mkdirSync(output)
const files = oldSpec.files.map(row => {
  pin(original(path.join('candidate', row.path)), row.sha256)
  const destination = at(path.join('candidate', row.path))
  const item = row.path === 'worker.json' ? (successor ? copy(priorWorker.path, destination, priorWorker.sha256) : save(destination, deployment))
    : row.path === 'controller.mjs' ? write(destination, candidateBytes)
      : copy(original(path.join('candidate', row.path)), destination, row.sha256)
  return { ...item, path: row.path }
})
const installationDigest = digest({ protocol: 'causetrail-controller-installation-v1', root: installationRoot, versionId, controllerEntry: 'controller.mjs', files })
const packagePin = reuseVersion ? copy(path.join(acceptedRoot, 'CONTROLLER_PACKAGE.json'), at('CONTROLLER_PACKAGE.json'),
  read(acceptedVersion.path).controllerPackageSha256) : save(at('CONTROLLER_PACKAGE.json'), { ...oldSpec, versionId, files, installationDigest })
assert.equal(read(packagePin.path).installationDigest, installationDigest)
if (reuseVersion) assert.deepEqual(read(packagePin.path).files, files)
const task = { ...prototype, taskId, runId, initialSource: starter.initialFiles[prototype.project.entry], initialFiles: starter.initialFiles,
  sourcePath: path.join(runRoot, 'workspace', prototype.project.entry), runnerPath: path.join(runRoot, 'workspace/check.mjs'),
  requirements: ['Implement exported synchronous function label(n: number): string across the three authorized modules.',
    'Return shipment:empty for zero and shipment:ready for positive quantities. Keep the prefix and state logic in separate named exports.'] }
let experimentPin
let repairPin
let repairEvidence
let ordinaryPin
let ordinary
let ordinaryRecoveryPin
let e3Assets
if (ordinaryRun) {
  ordinaryPin = pin(experimentPack)
  ordinary = read(ordinaryPin.path)
  assert.equal(ordinary.schema, 'causetrail.workbench-project-task.v1')
  assert.ok(typeof ordinary.objective === 'string' && ordinary.objective.trim() && ordinary.objective.length <= 4000)
  const { genericTSProjectSchema, prepareDockerGenericTSValidatorAssets, createGenericTSDevelopmentRunner } = await import('../src/multi-agent/generic-ts-validator.ts')
  const project = genericTSProjectSchema.parse(ordinary.project)
  const manifest = Object.keys(ordinary.initialFiles).sort()
  assert.ok(manifest.length > 0 && manifest.length <= 16 && manifest.every(name => /^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.ts$/.test(name)
    && typeof ordinary.initialFiles[name] === 'string' && Buffer.byteLength(ordinary.initialFiles[name]) <= 32768
    && !ordinary.initialFiles[name].includes('\0')))
  assert.ok(manifest.includes(project.entry))
  if (ordinary.recovery) {
    const { parentRunId, parentAttemptId, evidence: proof, candidateSha256, reason } = ordinary.recovery
    assert.match(parentRunId, /^[a-f0-9]{32}$/)
    assert.equal(parentAttemptId, 'p2-3-exec-production-' + parentRunId.slice(0, 12))
    assert.notEqual(parentRunId, runId)
    assert.equal(reason, 'GENERIC_TS_IMPORT_REJECTED')
    ordinaryRecoveryPin = pin(proof.path, proof.sha256)
    const diagnosis = read(ordinaryRecoveryPin.path)
    assert.equal(diagnosis.runId, parentRunId)
    assert.equal(diagnosis.attemptId, parentAttemptId)
    assert.equal(diagnosis.replay.compilerDiagnostic, reason)
    assert.equal(diagnosis.replay.exitCode, 1)
    assert.equal(diagnosis.replay.executedCandidate, false)
    assert.equal(diagnosis.candidateSha256, candidateSha256)
    assert.equal(sha(JSON.stringify(manifest.map(name => [name, ordinary.initialFiles[name]]))), candidateSha256)
  }
  e3Assets = prepareDockerGenericTSValidatorAssets(readFileSync(at('candidate/validator-assets/trusted/ttl-compiler.mjs'), 'utf8'), manifest, project)
  Object.assign(task, { objective: ordinary.objective, project, manifest, initialFiles: ordinary.initialFiles,
    initialSource: ordinary.initialFiles[project.entry], sourcePath: path.join(runRoot, 'workspace', project.entry),
    runnerSha256: sha(createGenericTSDevelopmentRunner(manifest)), requirements: [
      'Work only on the frozen TypeScript files. Use named synchronous functions and existing allowed TS capabilities.',
      'The independent compiler only accepts named imports from extensionless relative project paths, such as ./queue. Do not use .js or .ts import suffixes, package imports, or parent traversals.',
      'Preserve the declared entry and export. The controller runs its own independent behavior checks after the development check.',
    ] })
} else if (reuseVersion) {
  if (repairRun) {
    repairPin = pin(experimentPack)
    repairEvidence = read(repairPin.path)
    assert.equal(repairEvidence.schema, 'causetrail.signal-k-repair-evidence.v1')
    assert.equal(repairEvidence.classification, 'CANDIDATE_CAPABILITY_REJECTED')
    for (const row of repairEvidence.evidence) pin(row.path, row.sha256)
  } else experimentPin = pin(experimentPack)
  const qualification = path.join(outputs, 'causetrail-final-product-experiments-20261127-01', 'E3_SIGNAL_K_OFFLINE')
  const e3 = read(pin(path.join(qualification, 'QUALIFICATION.json'), '072ea02cc8251aebc059662d725525a9b54a217fa7ca8343d1219dd7b2adfb2a').path)
  const project = read(pin(path.join(qualification, 'evaluation-only', 'validator-spec.json'),
    'c0c325c83edf7f57e15da982d6d4460232ce3374278e1eeaaba732e67e792562').path)
  const sources = Object.fromEntries(e3.outputs[0].files.map(item => {
    const failed = repairEvidence?.candidateFiles.find(row => row.file === item.name)
    if (repairRun) assert.ok(failed)
    return [item.name, readFileSync(failed ? pin(failed.path, failed.sha256).path
      : pin(path.join(qualification, 'starter', item.name), item.sha256).path, 'utf8')]
  }))
  const manifest = Object.keys(sources).sort()
  if (repairRun) {
    assert.equal(sha(JSON.stringify(manifest.map(name => [name, sources[name]]))), repairEvidence.candidateSha256)
  }
  const { prepareDockerGenericTSValidatorAssets, createGenericTSDevelopmentRunner } = await import('../src/multi-agent/generic-ts-validator.ts')
  e3Assets = prepareDockerGenericTSValidatorAssets(readFileSync(at('candidate/validator-assets/trusted/ttl-compiler.mjs'), 'utf8'), manifest, project)
  Object.assign(task, { objective: 'Correct multi-turn numeric compass-angle normalization', project, manifest, initialFiles: sources,
    initialSource: sources[project.entry], sourcePath: path.join(runRoot, 'workspace', project.entry),
    runnerSha256: sha(createGenericTSDevelopmentRunner(manifest)), requirements: [
      'Normalize finite compass angles in radians into the canonical half-open range for a full turn.',
      'Preserve values already inside the canonical range exactly. Preserve the exported synchronous function and use the existing named dependency.',
      'The baseline compiled and returned numeric values, but the independent judge rejected the positive, negative and offset multi-turn cases.',
    ] })
  if (repairRun) {
    assert.equal(e3Assets.testManifestDigest, repairEvidence.testManifestDigest)
    task.objective = 'Repair the rejected Signal K compass-angle candidate within the existing validator capability contract'
    task.requirements = [...repairEvidence.modelVisibleRequirements]
  }
}
const token = { ...read(original('run-input/token-grant.json')), ...times, grantId: randomUUID(), taskId, runId, taskDigest: digest(task),
  attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' } }
if (successor) Object.assign(token.limits, { maxRunTokens: tokenLimit, usageOverrunPolicy: 'WARN_AND_CONTINUE' })
if (executorCompatibility) {
  const observed = captured.historicalAcceptedGatewayResponse
  assert.equal(token.roles.EXECUTOR.model, observed.requestedModel)
  assert.equal(token.roles.EXECUTOR.endpoint, captured.executor.endpoint)
  token.roles.EXECUTOR.responseContract = {
    modelIdentity: observed.binding, observedAlias: observed.observedModel, upstreamIdentity: observed.upstreamIdentity,
    evidenceSha256: baselineExecutorLedger.sha256,
  }
}
const automation = { ...read(original('run-input/automation.json')), taskId, runId,
  initialSha256: sha(JSON.stringify(Object.keys(task.initialFiles).sort().map(key => [key, task.initialFiles[key]]))) }
if (e3Assets) Object.assign(automation, { runnerSha256: task.runnerSha256, testManifestDigest: e3Assets.testManifestDigest,
  candidatePath: task.project.entry, projectManifest: task.manifest, behaviorChecks: task.project.cases.length })
const init = { 'task.json': task, 'automation.json': automation, 'token-grant.json': token }
const runPins = Object.fromEntries(Object.entries(init).map(([name, value]) => [name, save(runFile(name), value)]))
const runPackagePin = save(req('RUN_PACKAGE.json'), { ...read(original('RUN_PACKAGE.json')), taskId, runId,
  files: Object.entries(runPins).map(([name, row]) => ({ ...row, path: name })) })
const installPin = reuseVersion ? copy(path.join(acceptedRoot, 'grant-request', 'VERSION_INSTALL_PLAN.json'), req('VERSION_INSTALL_PLAN.json'),
  read(acceptedVersion.path).grantProof.installPlanSha256) : save(req('VERSION_INSTALL_PLAN.json'), { ...read(original('VERSION_INSTALL_PLAN.json')), ...times,
  versionId, installationRoot, controllerPackageSha256: packagePin.sha256 })
const plan = { ...read(original('RUN_PLAN.json')), ...times, versionId, installationRoot, taskId, runId, packageSha256: runPackagePin.sha256 }
plan.limits.tokens = tokenLimit
const planPin = save(req('RUN_PLAN.json'), plan)
const draft = read(original('RUN_INPUT_MANIFEST.json'))
const manifest = { ...draft, taskId, runId, controllerVersionId: versionId, controllerPackageSha256: packagePin.sha256, modelProviders: token.roles,
  runPlanSha256: planPin.sha256, runPackageSha256: runPackagePin.sha256, automationPolicy: automation, tokenBudget: tokenLimit,
  admissionTaskGrant: { ...draft.admissionTaskGrant, installationDigest, taskDigest: digest(task),
    tokenGrantDigest: digest(token), automationDigest: digest(automation), testManifestDigest: automation.testManifestDigest } }
const manifestPin = save(req('RUN_INPUT_MANIFEST.json'), manifest)
const observer = historical.observer
for (const row of [...Object.values(observer), historical.guardian, ...historical.guardianImports, historical.tls.patch,
  historical.priorActivation, historical.rootActivation.custodyProbe, historical.rootActivation.custodyBinding]) pin(row.path, row.sha256)
const session = { schema: 'causetrail.cross-domain-observer.v1', taskId, runId, uid: deployment.accessContract.uid,
  scriptSha256: observer.linuxScript.sha256, deployment, directory: windowsToWsl(path.join(evidence, 'linux')),
  socketPath: '/tmp/ctob-' + sha(taskId + '|' + runId).slice(0, 32) + '.sock', leaseMs: 5000, timeoutMs: 3600000 }
const sessionPin = save(req('SESSION_CONFIG.json'), session)
const capture = copy(path.join(source, 'scripts/capture-current-user-run.mjs'), at('Capture-Run.mjs'))
const candidateController = pin(at('candidate/controller.mjs'), sha(candidateBytes))
const controllerDelta = successor ? save(at('CONTROLLER_BUILD.json'), successorBuild) : save(at('CONTROLLER_NATIVE_DELTA.json'), { before: controller, after: candidateController,
  function: 'currentUserIdentity', oldEnvironment, newEnvironment, provenRepair: path.join(outputs,
    'causetrail-activated-v2-e2e-repair-20261121-01', 'MINIMAL_DIFF.patch') })
const tlsTemplate = read(old('grant-request/TLS_PRECLAIM_CONTRACT.json'))
const tlsPin = save(req('TLS_PRECLAIM_CONTRACT.json'), { ...tlsTemplate, taskId, runId, ...times, captureModule: capture,
  frozenInputs: { controllerPackage: packagePin, versionInstallPlan: installPin, runPlan: planPin, runPackage: runPackagePin, runInputManifest: manifestPin },
  supervisorProxyGate: { ...tlsTemplate.supervisorProxyGate, evidenceDirectory: path.join(evidence, 'supervisor-preclaim') } })
const commonPin = pin(old('Handoff-Common.mjs'), historicalPins['Handoff-Common.mjs'])
const common = reuseVersion ? write(at('Handoff-Common.mjs'), readFileSync(commonPin.path, 'utf8').replace("export const purposes = ['INSTALL', 'FINALIZE',", 'export const purposes = ['))
  : copy(commonPin.path, at('Handoff-Common.mjs'), commonPin.sha256)
const inherited = [common, copy(old('Owner-Custody-Binding.mjs'), at('Owner-Custody-Binding.mjs'), historicalPins['Owner-Custody-Binding.mjs'])]
const signerTemplate = pin(old('Owner-Grant-Signer.mjs'), historicalPins['Owner-Grant-Signer.mjs'])
const signer = readFileSync(signerTemplate.path, 'utf8').replaceAll('\r\n', '\n')
const signerText = background ? signer
  .replace("const minimumWindowMs", "import { approveBackgroundRun, writeBackgroundApproval } from './Owner-Batch-Approval.mjs'\n\nconst minimumWindowMs")
  .replace('async function signFive(expectedIndex)', 'async function signFive(expectedIndex, background)')
  .replace("  for (const { purpose } of payloads) approveOwner('SIGN_' + purpose, requests)",
    "  const combinedReview = background ? approveBackgroundRun(requests) : undefined\n  if (!background) for (const { purpose } of payloads) approveOwner('SIGN_' + purpose, requests)")
  .replace('  assertSigningApprovals(verified)', '  if (!background) assertSigningApprovals(verified)')
  .replace("  console.log(JSON.stringify({ status: 'FIVE_GRANTS_SIGNED_PENDING_EXECUTION_APPROVAL'",
    "  if (background) writeBackgroundApproval(verified, indexPin, combinedReview, key)\n  console.log(JSON.stringify({ status: 'GRANTS_SIGNED'")
  .replace("    need(process.argv[2] === 'sign-five', 'HANDOFF_SIGNER_MODE_REJECTED')\n    await signFive(process.argv[3])",
    "    need(['sign-five', 'sign-five-background'].includes(process.argv[2]), 'HANDOFF_SIGNER_MODE_REJECTED')\n    await signFive(process.argv[3], process.argv[2] === 'sign-five-background')") : signer
if (background) assert.ok(signerText.includes('if (background) writeBackgroundApproval(') && signerText.includes("process.argv[2] === 'sign-five-background'"))
inherited.push(background ? write(at('Owner-Grant-Signer.mjs'), signerText) : copy(signerTemplate.path, at('Owner-Grant-Signer.mjs'), signerTemplate.sha256))
const batchApproval = copy(path.join(source, 'scripts/p2-3-owner-batch-approval.mjs'), at('Owner-Batch-Approval.mjs'))
const approval = readFileSync(old('Owner-Approval.mjs'), 'utf8')
  .replace("'SIGN_INSTALL','SIGN_FINALIZE'", "'APPROVE_BACKGROUND_RUN','SIGN_INSTALL','SIGN_FINALIZE'")
  .replace("Responses omits max_output_tokens for both roles. The provider can still impose its own context and output limits. Incomplete or invalid responses stop.",
    "The reviewed Runtime pins the Responses output parameter to 4096. Incomplete or invalid responses stop.")
  .replace("Token usage is record-only. The displayed Token thresholds are for reporting. There is no verified remote hard Token or dollar cap. The bill can exceed earlier estimates.",
    successor ? "The signed local Run budget is 500000 tokens. Valid usage above a single request reservation or estimate is recorded in full and warns; the aggregate budget still gates the Run. Provider billing is independent of this limit."
      : "The reviewed Runtime uses a bounded local 221056 Token contract. Provider billing is independent of that local limit.")
  .replace("Missing or invalid Usage is recorded as unknown. An otherwise valid response can continue. The actual amount remains unknown until verified against billing.",
    "Missing or invalid Usage stops under this Runtime. No automatic resend.")
  .replace("Executor trusts only the authenticated Codex2API HTTPS route and requested deepseek-v4-pro-0813 selector. The reported label is observational. Actual upstream model identity is NOT_VERIFIED.",
    executorCompatibility ? "Executor accepts only the fixed, authenticated Codex2API route and selector deepseek-v4-pro-0813 with either its exact echo or the historical deepseek-v4-pro echo and a valid response ID. The gateway echo provides no independent proof of the upstream model. Upstream identity is NOT_VERIFIED."
      : "Executor uses the pinned Codex2API HTTPS route and requested deepseek-v4-pro-0813 selector. Actual upstream model identity is NOT_VERIFIED.")
const approvalPin = write(at('Owner-Approval.mjs'), approval)
const preparer = copy(path.join(source, 'scripts/p2-2-handoff-requests.mjs'), at('Prepare-User-Release.mjs'))
const seededDispatch = readFileSync(old('Frozen-Run-Dispatch.mjs'), 'utf8').replaceAll('\r\n', '\n')
const dispatchSupport = write(at('Dispatch-Support.mjs'), seededDispatch.slice(0, seededDispatch.indexOf('async function startOnce('))
  .replace("import { publishReadback } from './Run-Readback.mjs'\n", '')
  .replace('requests, consumedVersion = false)', 'requests, consumedVersion = false, consumedRun = false)')
  .replace("if (!consumedVersion || !['INSTALL', 'FINALIZE'].includes(item.purpose))", "if (!consumedRun && (!consumedVersion || !['INSTALL', 'FINALIZE'].includes(item.purpose)))")
  + '\nexport { baseEnvironment, readUserCredentials, requireGoodCapture }\n')
let readback = readFileSync(old('Run-Readback.mjs'), 'utf8')
if (reuseVersion) readback = readback.replace("  need(acceptance.status === 'USER_VERSION_READBACK_ACCEPTED'",
  "  checked(config.acceptedVersion)\n  need(config.acceptedVersion.path === acceptanceFile && acceptance.status === 'USER_VERSION_READBACK_ACCEPTED'")
readback = readback.replace('candidateSha, accountingMode) {', 'candidateSha, accountingMode, sourceSha = candidateSha) {')
  .replace('acceptance.sourceSha256 === candidateSha', 'acceptance.sourceSha256 === sourceSha')
  .replace("const candidate = path.join(runRoot, 'workspace', 'src', 'ttl-cache.ts'), candidateSha = sha(readFileSync(candidate))",
    "const task = result.values.task, workspace = path.join(runRoot, 'workspace')\n  const candidate = path.join(workspace, task.project.entry)\n  const files = task.manifest.slice().sort().map(name => [name, readFileSync(path.join(workspace, name), 'utf8')])\n  const candidateSha = sha(JSON.stringify(files))\n  const sourceSha = sha(readFileSync(candidate))")
  .replace('ledger, candidateSha, accountingMode)', 'ledger, candidateSha, accountingMode, sourceSha)')
  .replace("&& (role !== 'EXECUTOR' || (item.responseModel", "&& (accountingMode !== 'RECORD_ONLY' || role !== 'EXECUTOR' || (item.responseModel")
  .replace('  return { status: \'PASS\', formalAcceptance: \'PASS\',', [
    "  const development = run.result.artifacts.find(item => item.kind === 'TEST_COMMAND')",
    '  const candidateReceipt = development?.candidateExecution',
    "  need(candidateReceipt?.dockerJoint?.scope === 'FORMAL' && candidateReceipt.dockerJoint.candidateSha256 === candidateSha",
    '    && candidateReceipt.dockerJoint.testManifestDigest === scopes.DOCKER_ENVIRONMENT.testManifestDigest',
    "    && candidateReceipt.dockerJoint.workerDeploymentDigest === scopes.DOCKER_ENVIRONMENT.workerDeploymentDigest, 'P2_CANDIDATE_RECEIPT_REJECTED')",
    "  return { status: 'PASS', formalAcceptance: 'PASS',",
  ].join('\n'))
if (successor) {
  readback = readback.replace('const dispatches = new Map()', 'const dispatches = new Map(), overrunWarnings = new Map()')
    .replace('    tail = digest\n', [
      "    if (row.kind === 'MODEL_USAGE_OVERRUN_WARNING') {",
      "      need(row.detail?.requestId && !overrunWarnings.has(row.detail.requestId), 'OWNER_BUDGET_WARNING_REJECTED')",
      '      overrunWarnings.set(row.detail.requestId, row.detail)',
      '    }', '    tail = digest', '',
    ].join('\n'))
    .replace('return { tail, state, dispatches }', 'return { tail, state, dispatches, overrunWarnings }')
    .replace('  const actual = known.reduce', [
      "  if (approvedLimits.usageOverrunPolicy === 'WARN_AND_CONTINUE') {",
      '    let warningCount = 0',
      '    for (const row of known) {',
      '      const reservationExceeded = row.usage.inputTokens > row.inputReservation || row.usage.outputTokens > row.maxOutputTokens',
      '      const estimateExceeded = row.usage.inputTokens > row.estimatedInputTokens',
      '      const warning = ledger.overrunWarnings.get(row.requestId)',
      '      if (reservationExceeded || estimateExceeded) warningCount++',
      '      need((reservationExceeded || estimateExceeded)',
      '        ? warning?.reservationExceeded === reservationExceeded && warning.estimateExceeded === estimateExceeded',
      "        : !warning, 'OWNER_BUDGET_WARNING_REJECTED')",
      '    }',
      "    need(ledger.overrunWarnings.size === warningCount, 'OWNER_BUDGET_WARNING_REJECTED')",
      '  }', '  const actual = known.reduce',
    ].join('\n'))
    .replace('canonical(metrics.limits) === canonical(approvedLimits)',
      'canonical(metrics.limits) === canonical(approvedLimits) && canonical(ledger.state.limits) === canonical(approvedLimits)')
    .replace('const sourceSha = sha(readFileSync(candidate))', 'const sourceSha = candidateSha')
    .replace(': item.usage.outputTokens <= expected.maxOutputTokens && item.usage.inputTokens <= expected.maxInputTokens)', [
      '          : item.maxOutputTokens === expected.maxOutputTokens && item.inputReservation === expected.maxInputTokens',
      "            && (paid.limits.usageOverrunPolicy === 'WARN_AND_CONTINUE'",
      '              || (item.usage.outputTokens <= expected.maxOutputTokens && item.usage.inputTokens <= expected.maxInputTokens)))',
    ].join('\n'))
    .replace('candidate: { path: candidate, sha256: candidateSha }',
      'candidate: { workspace, manifest: task.manifest, sha256: candidateSha, entry: { path: candidate, sha256: sha(readFileSync(candidate)) } }')
}
if (executorCompatibility) {
  readback = readback.replace('function assertCompleted(report', [
    'export function assertExecutorResponseBinding(requests, ledger, expected, provenance) {',
    '  const contract = expected.responseContract',
    "  const rows = requests.filter(row => row.role === 'EXECUTOR')",
    "  need(contract?.modelIdentity === 'OWNER_TRUSTS_PINNED_PROVIDER_ROUTE' && contract.upstreamIdentity === 'NOT_VERIFIED'",
    '    && rows.length > 0 && rows.every(row => {',
    '      const dispatch = ledger.dispatches.get(row.requestId), model = row.responseModel',
    '      return dispatch?.endpoint === expected.endpoint && dispatch.model === expected.model',
    '        && dispatch.maxOutputTokens === expected.maxOutputTokens && canonical(dispatch.responseContract) === canonical(contract)',
    '        && model?.requestedModel === expected.model && model.binding === contract.modelIdentity',
    '        && model.upstreamIdentity === contract.upstreamIdentity',
    "        && (model.observation === 'EXACT' && model.observedModel === expected.model",
    "          || model.observation === 'MISMATCH' && model.observedModel === contract.observedAlias)",
    "        && /^[A-Za-z0-9._:-]{1,128}$/.test(row.responseId ?? '') && /^[a-f0-9]{64}$/.test(row.responseSha256 ?? '')",
    "    }), 'OWNER_E2E_EXECUTOR_RESPONSE_BINDING_REJECTED')",
    '  need(rows.some(row => row.requestId === provenance?.logicalRequestId && row.responseId === provenance.responseId',
    "    && row.model === provenance.modelId && row.provider === provenance.providerId), 'OWNER_E2E_EXECUTOR_CANDIDATE_BINDING_REJECTED')",
    '  return rows.map(row => ({ ...row.responseModel, responseId: row.responseId, responseSha256: row.responseSha256 }))',
    '}', '', 'function assertCompleted(report',
  ].join('\n'))
    .replace('  const trusted = run.result.approval.validation.trustedTestExecution',
      '  const executorResponseIdentity = assertExecutorResponseBinding(requests, ledger, paid.modelProviders.EXECUTOR, run.result.provenance)\n  const trusted = run.result.approval.validation.trustedTestExecution')
    .replace('totalTokens: metrics.totalTokens, roles: metrics.roles, budgetTail: ledger.tail',
      'totalTokens: metrics.totalTokens, roles: metrics.roles, executorResponseIdentity, budgetTail: ledger.tail')
}
const readbackPin = write(at('Run-Readback.mjs'), readback)
const ownerWorkflow = copy(path.join(source, 'scripts/p2-3-owner-workflow.mjs'), at('Owner-Workflow.mjs'))
const dispatch = copy(path.join(source, 'scripts/p2-2-handoff-command.mjs'), at('Frozen-Run-Dispatch.mjs'))
const staging = copy(path.join(source, 'scripts/p2-2-validator-assets.sh'), at('Validator-Assets.sh'))
const priorAssetRequest = successor ? read(pin(path.join(predecessor, 'VALIDATOR_ASSET_DEPLOYMENT_REQUEST.json'),
  candidateReceiptRepair ? 'eeb2436fc97999bca16bdaa19f0fb92e72747a899162c83d2bd60faf7d86e1c0'
    : multifileHost ? '6e6b88437c5887234b5119c89dc84f20c832c93ddaca41fd3d625a0355b05a10'
    : executorCompatibility ? 'e14d4d7c5e4c8380991ca465c67bbb3854dd33abbbb7f57bc564494c3ba800df' : 'cee50033d17fcc1cb282e8c6e9242e3bc08529e4ca97df96c2af9938c76d7e99').path) : undefined
const assetFiles = priorAssetRequest?.files ?? deployment.validatorAssets.files.map(row => ({ ...row,
  source: row.path === 'trusted/ttl-compiler.mjs' ? oldAssetsRoot + '/' + row.path
    : windowsToWsl(at(path.join('candidate/validator-assets', row.path))) }))
const assetManifest = write(at('VALIDATOR_ASSETS.tsv'), assetFiles.map(row =>
  [row.sha256, row.bytes, row.path, row.source].join('\t')).join('\n') + '\n')
if (successor) assert.equal(assetManifest.sha256, priorAssetRequest.manifest.sha256)
const assetsRequest = save(at('VALIDATOR_ASSET_DEPLOYMENT_REQUEST.json'), {
  ...(successor ? { status: 'REUSE_EXISTING_READ_ONLY', reuseExisting: true } : { status: 'PENDING_OWNER_APPROVAL' }), usesRunGrant: false,
  distribution: deployment.distribution, linuxIdentity: deployment.accessContract.linuxUser, root: deployment.validatorAssets.root,
  previousRoot: oldAssetsRoot, manifest: assetManifest, script: staging, files: assetFiles })
const q = value => "'" + value.replaceAll("'", "''") + "'"
const command = write(at('COMMAND.ps1'), [
  "param([Parameter(Mandatory=$true)][ValidateSet('version-preflight','verify-requests','verify-assets','verify-prerequisites','deploy-assets','sign','install','execute','readback','workflow')][string]$Stage,",
  " [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{64}$')][string]$RequestSha256,[string]$SignedSha256,[string]$AssetApproval)",
  "$ErrorActionPreference='Stop'",
  "if($PSScriptRoot -cne " + q(output) + " -or $PSVersionTable.PSEdition -ne 'Desktop' -or -not [Environment]::Is64BitProcess){throw 'P2_FIXED_OWNER_SHELL_REQUIRED'}",
  '$node=' + q(historical.node.path),
  '$entry=' + q(dispatch.path),
  "if((Get-FileHash -LiteralPath $node).Hash.ToLowerInvariant() -cne " + q(historical.node.sha256) + " -or",
  "   (Get-FileHash -LiteralPath $entry).Hash.ToLowerInvariant() -cne " + q(dispatch.sha256) + "){throw 'P2_COMMAND_PIN_REJECTED'}",
  '$invokeArgs=@($Stage,$RequestSha256)',
  'if($SignedSha256){$invokeArgs+=@($SignedSha256)}',
  'if($AssetApproval){$invokeArgs+=@($AssetApproval)}',
  '& $node $entry @invokeArgs',
  'exit $LASTEXITCODE', '',
].join('\n'))
const fixedPins = save(at('FIXED_PINS.json'), [...inherited, batchApproval, approvalPin, preparer, dispatchSupport, dispatch, ownerWorkflow, readbackPin, capture,
  staging, assetManifest, assetsRequest, command, publicKey, controllerDelta, controller, previousAudit, fixture,
  ...(failureEvidence ? [failureEvidence, baselineExecutorLedger] : []), ...(hostFailureEvidence ? [hostFailureEvidence] : []), ...Object.values(observer),
  historical.guardian, ...historical.guardianImports, historical.tls.patch, historical.rootActivation.custodyProbe,
  historical.rootActivation.custodyBinding, historical.rootActivation.proposal, historical.rootActivation.establishReceipt, historical.priorActivation,
  ...(acceptedVersion ? [acceptedVersion] : []), ...(experimentPin ? [experimentPin] : []),
  ...(ordinaryPin ? [ordinaryPin] : []),
  ...(ordinaryRecoveryPin ? [ordinaryRecoveryPin] : []),
  ...(repairPin ? [repairPin, ...repairEvidence.evidence, ...repairEvidence.candidateFiles.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))] : [])])
const configPath = save(at('HANDOFF_INPUTS.json'), { schema: historical.schema, output, project: projectRoot, source,
  ...(background && { background: true }),
  ...(reuseVersion && { acceptedVersion }),
  ...(experimentPin && { experiment: experimentPin }),
  ...(repairPin && { repair: repairPin }),
  ...(ordinaryPin && { ordinary: { workspace: ordinary.workspace, input: ordinaryPin } }),
  account: historical.account, subject: historical.subject, versionId, installationRoot, dataRoot, taskId, runId, attemptId,
  custodyPath: historical.custodyPath, custodyContract: historical.custodyContract, rootActivation: historical.rootActivation,
  node: historical.node, powershell: historical.powershell, whoami: historical.whoami, wsl: historical.wsl, observer,
  guardian: historical.guardian, guardianImports: historical.guardianImports, priorActivation: historical.priorActivation, fixedPins,
  releasePrepare: preparer,
  tls: { patch: historical.tls.patch, capture }, assetManifest, staging, assetsRequest, command,
  requiredAbsent: [runRoot, path.join(dataRoot, 'config/claims', runId + '.json'),
    path.join(dataRoot, 'config/execution-attempts', runId, attemptId + '.json'),
    ...(!reuseVersion ? [installationRoot, path.join(dataRoot, 'config/version-install-claims', versionId + '.json'),
      path.join(dataRoot, 'config/versions', versionId)] : [])] })
const pinned = [...Object.values(observer), ...historical.guardianImports, historical.tls.patch, capture, staging, assetsRequest,
  assetManifest, tlsPin, configPath, fixedPins, command, preparer, dispatch, readbackPin]
const binding = { schema: 'causetrail.current-user.run-authorization-binding.v1', taskId, runId, attemptId,
  manifestSha256: manifestPin.sha256, controllerPackageSha256: packagePin.sha256, predecessor: null, guardian: short(historical.guardian),
  sessionConfig: short(sessionPin), sessionDirectory: path.join(evidence, 'session-capture'),
  observer: { sessionModule: short(observer.sessionModule), captureModule: short(observer.captureModule), verifierModule: short(observer.verifierModule),
    windowsBinary: short(observer.windowsBinary), windowsDirectory: path.join(evidence, 'windows'), workingDirectory: projectRoot },
  fixedAssets: [...new Map(pinned.filter(row => ![observer.sessionModule, observer.captureModule, observer.verifierModule, observer.windowsBinary]
    .some(excluded => excluded.path === row.path)).map(row => [row.path, short(row)])).values()] }
const bindingPin = save(req('RUN_AUTHORIZATION_BINDING.json'), binding)
const { deriveScopes, readRequests } = await import(pathToFileURL(preparer.path).href)
const scopes = deriveScopes({ versionId, installationRoot, installationDigest, controllerPackageSha256: packagePin.sha256 },
  installPin, binding, manifest, plan, deployment, manifestPin, bindingPin, runPins['token-grant.json'], token)
const scopePin = save(req('GRANT_SCOPES.json'), scopes)
const choices = Object.entries(scopes).map(([purpose, scope]) => ({ grantId: randomUUID(), purpose, scopeSha256: digest(scope) }))
const decisionPin = save(req('OWNER_DECISION.json'), { schema: 'causetrail.user-owner-decision.v1', ownerSid: historical.subject.sid, choices })
const payloads = choices.map(choice => save(req('payloads/' + choice.purpose + '.json'), { ...choice, schema: 'causetrail.user-grant.v1',
  ownerDecisionSha256: decisionPin.sha256, subject: historical.subject, ...times, maximumUses: 1 }))
const index = save(req('REQUEST_INDEX.json'), { schema: 'causetrail.user-grant-request-index.v1', approved: false, startable: false,
  taskId, runId, attemptId, rootSha256: publicKey.sha256, activation: historical.priorActivation, ...times, controller: candidateController,
  controllerPackage: packagePin, installPlan: installPin, runPlan: planPin, runPackage: runPackagePin, manifest: manifestPin,
  token: runPins['token-grant.json'], session: sessionPin, binding: bindingPin, tls: tlsPin, scopes: scopePin, decision: decisionPin, payloads })
assert.equal(readRequests().index.sha256, index.sha256)
if (reuseVersion) {
  const installed = await import(pathToFileURL(path.join(installationRoot, 'controller.mjs')).href)
  const { loadRunAuthorizationBinding } = await import('../src/multi-agent/current-user-run-input.ts')
  const input = installed.loadRunInput({ localAppData: path.dirname(dataRoot), identity: installed.currentUserIdentity,
    manifestPath: manifestPin.path, manifestSha256: manifestPin.sha256,
    controllerPackagePath: packagePin.path, controllerPackageSha256: packagePin.sha256 })
  try {
    const authorized = loadRunAuthorizationBinding(input, bindingPin.path, bindingPin.sha256)
    assert.deepEqual(authorized.scopes, scopes)
    assert.equal(authorized.binding.attemptId, attemptId)
    input.assertGrantFinalized()
    input.assertUnused()
    save(at('LAUNCH_BINDING_PREFLIGHT.json'), { status: 'PASS_OFFLINE', taskId, runId, attemptId,
      binding: bindingPin, scopes: scopePin, acceptedVersion, runStarted: false, modelRequests: 0 })
  } finally { input.close() }
}
console.log(JSON.stringify({ status: 'UNSIGNED_FIXED_HANDOFF', taskId, runId, attemptId, versionId, ...times,
  controller: candidateController, command, index, binding: bindingPin, session: sessionPin, scopes: scopePin, assetsRequest }))
