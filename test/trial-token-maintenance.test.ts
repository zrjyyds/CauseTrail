import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { renderFormalPackage, readFormalReference } from '../scripts/prepare-causetrail-formal-live.js'
import { formalLiveIdentity, formalLiveTask, FORMAL_FEE_AUTHORITY } from '../src/multi-agent/trial-formal-live.js'
import { FORMAL_TOKEN_LIMITS, type TokenTrialGrant } from '../src/multi-agent/trial-token-contract.js'
import { JOINT_CODE_FILES } from '../src/multi-agent/trial-joint-assets.js'
import { createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { tokenFixture } from './trial-token-budget-fixture.js'

const win = { skip: process.platform !== 'win32', timeout: 30000 }
const ps = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const stage = 'authorization-request-final/', jointFile = stage + 'code/joint-authorization.json'
const runId = 'e34557e9dfbc4b7ca8488a43a6bc6b50', identity = formalLiveIdentity(runId)
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
// Ephemeral test key only; private bytes are never read from or written to disk.
const keys = generateKeyPairSync('rsa', { modulusLength: 3072 }), jwk = keys.publicKey.export({ format: 'jwk' })
const publicKey = { modulus: Buffer.from(jwk.n!, 'base64url').toString('base64'), exponent: Buffer.from(jwk.e!, 'base64url').toString('base64') }
function invoke(script: string, args: string[]) {
  return spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve(script), ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 25000,
      env: { ...process.env, PSModulePath: 'C:/Windows/System32/WindowsPowerShell/v1.0/Modules' } })
}
function generated(custom = false, configure?: (grant: TokenTrialGrant) => void) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'causetrail-token-consumer-')))
  const output = path.join(root, 'run/generated'), candidate = path.join(root, 'run/frozen-test-only')
  const grant = tokenFixture().grant
  grant.limits = { ...FORMAL_TOKEN_LIMITS, ...(custom ? { maxRunTokens: 650123, maxSupervisorRequests: 5, maxExecutorRequests: 11, maxRunDurationMs: 3000000 } : {}) }
  const task = formalLiveTask(runId, grant.limits)
  Object.assign(grant, { taskId: task.taskId, runId, authorityId: FORMAL_FEE_AUTHORITY, taskDigest: sha256Canonical(task),
    attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' }, expiresAt: new Date(Date.now() + 3 * 3600000).toISOString() })
  grant.extensionAuthority.authorityId = FORMAL_FEE_AUTHORITY
  configure?.(grant)
  const assets = new Map(JOINT_CODE_FILES.map(file => [file, Buffer.from('OFFLINE_VIRTUAL_ASSET_MUST_NOT_EXECUTE:' + file)]))
  assets.set('runtime/ttl-runner.mjs', Buffer.from(createTTLRunner(pathToFileURL(path.join(identity.versionRoot, 'code/runtime/ttl-compiler.mjs')).href, true)))
  const files = renderFormalPackage({ reference: readFormalReference(), output, runId, grant, assets,
    contract: { layout: 'JOINT_CODE_V1', versionRoot: identity.versionRoot,
      files: [...assets].map(([file, bytes]) => ({ path: file, length: bytes.length, sha256: hash(bytes) })),
      inputs: [{ file: 'OFFLINE_VIRTUAL_BUILD_NOT_PRODUCTION', sha256: 'a'.repeat(64) }] } })
  for (const [relative, bytes] of files) { const file = path.join(output, relative); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes, { flag: 'wx' }) }
  mkdirSync(path.join(output, 'deployment-evidence'))
  return { root, output, candidate, grant }
}
function freeze(sample: ReturnType<typeof generated>) {
  return invoke('scripts/prepare-causetrail-jit-authorization-artifact.ps1', ['-FreezeRoot', sample.output, '-CandidateRoot', sample.candidate, '-ValidityHours', '2', '-FormalFreeze'])
}
function fixture(custom = false, configure?: (grant: TokenTrialGrant) => void) {
  const sample = generated(custom, configure), jit = freeze(sample)
  assert.equal(jit.status, 0, jit.stdout + jit.stderr)
  const { root, candidate, grant } = sample
  const manifest = JSON.parse(readFileSync(path.join(candidate, 'CANDIDATE_MANIFEST.json'), 'utf8'))
  const productionPolicyShape = { schema: 'causetrail.maintenance.policy.v2', enabled: false, executionMode: 'FORMAL_WINDOWS_JOINT_V1',
    runId, taskId: grant.taskId, target: identity.versionRoot, runRoot: path.resolve('../outputs/formal-live-' + runId),
    jointAuthorizationSha256: hash(readFileSync(path.join(candidate, jointFile))), approverSid: FORMAL_FEE_AUTHORITY }
  const policy = { ...productionPolicyShape, runRoot: path.dirname(candidate), keyId: 'test-token-maintenance', hostId: 'test-host', maintenanceSid: 'test-maintainer',
    publicKey, publicKeySha256: hash('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + publicKey.modulus + '\n' + publicKey.exponent) }
  const data = { environment: 'TEST_ONLY', productionPolicyShape, policy, freezeRoot: candidate, requestSha256: manifest.request.sha256,
    identity: { sid: 'test-maintainer', elevated: true, integritySid: 'S-1-16-12288', restorePrivilegePresent: true } }
  const save = () => writeFileSync(path.join(root, 'OFFLINE_FIXTURE.json'), JSON.stringify(data))
  save(); mkdirSync(path.join(root, 'state'))
  const run = (mode = 'Context') => invoke('test/trial-token-maintenance.ps1', ['-FixtureRoot', root, '-Mode', mode])
  const alter = (relative: string, change: (value: any) => void) => {
    const file = path.join(candidate, relative), value = JSON.parse(readFileSync(file, 'utf8'))
    change(value); writeFileSync(file, JSON.stringify(value))
  }
  const approve = (changes: Record<string, unknown> = {}) => {
    const result = run(); assert.equal(result.status, 0, result.stdout + result.stderr)
    const payload = Buffer.from(JSON.stringify({ ...JSON.parse(result.stdout).payload, ...changes }))
    writeFileSync(path.join(root, 'TEST_ONLY_APPROVAL.json'), JSON.stringify({ schema: 'causetrail.maintenance.grant.v1',
      payloadBase64: payload.toString('base64'), signatureBase64: sign('sha256', payload, keys.privateKey).toString('base64') }))
  }
  const checkNoEffects = () => {
    assert.deepEqual(readdirSync(path.join(root, 'state')), [])
    assert.deepEqual(readdirSync(path.join(candidate, 'deployment-evidence')), [])
    assert.deepEqual(readFileSync(path.join(candidate, jointFile)), readFileSync(path.join(sample.output, jointFile)))
  }
  console.log('TOKEN_CONSUMER_OFFLINE_EVIDENCE', root)
  return { ...sample, data, manifest, save, run, alter, approve, checkNoEffects }
}

for (const custom of [false, true]) it('actual generated Token v2 through JIT and maintenance consumer: ' + (custom ? 'reviewed custom limits' : 'initial limits'), win, () => {
  const f = fixture(custom), result = f.run()
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.status, 'PASS_OFFLINE_ACTUAL_TOKEN_CONTEXT')
  assert.equal(value.payload.operation, 'DEPLOY_FROZEN_FORMAL_JOINT_V1')
  assert.equal(value.payload.environment, 'TEST_ONLY'); assert.equal(value.payload.roleStarts, 0); assert.equal(value.payload.paidRequests, 0)
  const request = readFileSync(f.manifest.request.path, 'utf8')
  for (const [key, limit] of Object.entries(f.grant.limits)) assert.ok(request.includes('Runtime ' + key + ': ' + limit), key)
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) for (const field of ['model', 'providerId', 'endpoint', 'usageFormat', 'maxOutputTokens'] as const) {
    assert.ok(request.includes('Runtime ' + role + ' ' + field + ': ' + f.grant.roles[role][field]))
  }
  assert.ok(request.includes('Extension keyId: offline-key'))
  assert.ok(request.includes('Extension allowed dimensions: maxRunTokens,maxSupervisorRequests,maxExecutorRequests,maxRunDurationMs'))
  assert.ok(!request.match(/Runtime fee|Runtime currency|Runtime maximum cost|Runtime fees|Maximum fee:/))
  assert.ok(!readdirSync(path.join(f.candidate, stage + 'code')).some(name => name.startsWith('billing-')))
  f.checkNoEffects()
})

const faults: Record<string, (joint: any) => void> = {
  'controller downgrade': j => { j.protocol = 'formal-joint-controller-v1' },
  'unknown controller': j => { j.protocol = 'formal-joint-controller-v9' },
  'grant downgrade': j => { j.feeGrant.protocol = 'formal-joint-fee-grant-v1' },
  'mixed testOnly': j => { j.testOnly = {} },
  'missing limits': j => { delete j.feeGrant.limits },
  'fee field': j => { j.feeGrant.currency = 'USD' },
  'string tokens': j => { j.feeGrant.limits.maxRunTokens = '500000' },
  'negative tokens': j => { j.feeGrant.limits.maxRunTokens = -1 },
  'fraction requests': j => { j.feeGrant.limits.maxExecutorRequests = 1.5 },
  'automatic retry': j => { j.feeGrant.limits.maxAutomaticRetries = 1 },
  'timer overflow': j => { j.feeGrant.limits.maxModelRequestDurationMs = 2147483648 },
  'invalid warning': j => { j.feeGrant.limits.warningThreshold = 1 },
  'task': j => { j.feeGrant.taskId = 'other' },
  'run': j => { j.feeGrant.runId = 'other' },
  'attempt': j => { j.feeGrant.attempts.B = 'other' },
  'authority': j => { j.feeGrant.authorityId = 'self-approved' },
  'expired grant': j => { j.feeGrant.expiresAt = '2020-01-01T00:00:00.000Z' },
  'model': j => { j.feeGrant.roles.EXECUTOR.model = 'other' },
  'endpoint': j => { j.feeGrant.roles.EXECUTOR.endpoint += '/extra' },
  'context': j => { j.feeGrant.roles.EXECUTOR.contextWindowTokens = 1 },
  'output': j => { j.feeGrant.roles.EXECUTOR.maxOutputTokens = 16385 },
  'usage': j => { j.feeGrant.roles.EXECUTOR.usageFormat = 'AUTO_GUESS' },
  'parameter': j => { j.feeGrant.roles.EXECUTOR.outputLimitParameter = 'max_tokens' },
  'capability injection': j => { j.feeGrant.roles.EXECUTOR.capabilityEvidence = 'ref\n- Runtime maxRunTokens: unlimited' },
  'extension authority': j => { j.feeGrant.extensionAuthority.authorityId = 'executor' },
  'invalid public key': j => { j.feeGrant.extensionAuthority.publicKeySpki = 'not-a-key' },
  'wrong key algorithm': j => { j.feeGrant.extensionAuthority.publicKeySpki = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString() },
  'string extensible': j => { j.feeGrant.extensionAuthority.extensible = 'true' },
}
for (const [name, change] of Object.entries(faults)) it('actual Token v2 consumer rejects before test claim: ' + name, win, () => {
  const f = fixture(); f.alter(jointFile, change)
  const result = f.run('Invoke')
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /MAINTENANCE_(FORMAL|TOKEN|JOINT)/)
  assert.deepEqual(readdirSync(path.join(f.root, 'state')), [])
  assert.deepEqual(readdirSync(path.join(f.candidate, 'deployment-evidence')), [])
})
for (const name of ['scope budget', 'scope key', 'scope paid', 'scope mode', 'policy hash', 'task digest', 'expired scope', 'asset bytes'] as const) {
  it('actual Token v2 frozen binding rejects: ' + name, win, () => {
    const f = fixture()
    if (name === 'scope budget') f.alter(stage + 'SCOPE.json', s => { s.runtimeAuthorization.limits.maxRunTokens++ })
    if (name === 'scope key') f.alter(stage + 'SCOPE.json', s => { s.runtimeAuthorization.extensionAuthority.keyId = 'different' })
    if (name === 'scope paid') f.alter(stage + 'SCOPE.json', s => { s.maximumPaidModelRequests = 1 })
    if (name === 'scope mode') f.alter(stage + 'SCOPE.json', s => { s.mode = 'WINDOWS_JOINT_TEST_ONLY_V1' })
    if (name === 'policy hash') { f.data.policy.jointAuthorizationSha256 = '0'.repeat(64); f.save() }
    if (name === 'task digest') f.alter(jointFile, j => { j.feeGrant.taskDigest = '0'.repeat(64) })
    if (name === 'expired scope') f.alter(stage + 'SCOPE.json', s => { s.expiresAt = '2020-01-01T00:00:00.000Z' })
    if (name === 'asset bytes') writeFileSync(path.join(f.candidate, stage + 'code/' + JOINT_CODE_FILES[0]), 'CORRUPTED_OFFLINE_ASSET')
    const result = f.run('Invoke'); assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, /MAINTENANCE_/)
    assert.deepEqual(readdirSync(path.join(f.root, 'state')), []); assert.deepEqual(readdirSync(path.join(f.candidate, 'deployment-evidence')), [])
  })
}
it('Token v2 JIT rejects mixed protocol before any candidate copy', win, () => {
  const f = generated(), file = path.join(f.output, jointFile), joint = JSON.parse(readFileSync(file, 'utf8'))
  joint.protocol = 'formal-joint-controller-v1'; writeFileSync(file, JSON.stringify(joint))
  const result = freeze(f); assert.equal(result.status, 1); assert.ok(!existsSync(f.candidate))
  assert.match(result.stderr, /MAINTENANCE_JOINT_PROTOCOL_REJECTED/)
})
it('Token v2 review text cannot contradict machine limits even with a rebound request hash', win, () => {
  const f = fixture(), request = readFileSync(f.manifest.request.path, 'utf8').replace('Runtime maxRunTokens: 500000', 'Runtime maxRunTokens: 500001')
  writeFileSync(f.manifest.request.path, request); f.manifest.request.sha256 = hash(request); f.manifest.request.length = Buffer.byteLength(request)
  writeFileSync(path.join(f.candidate, 'CANDIDATE_MANIFEST.json'), JSON.stringify(f.manifest))
  f.data.requestSha256 = hash(request); f.save()
  const result = f.run('Invoke'); assert.equal(result.status, 1); assert.match(result.stderr, /MAINTENANCE_REQUEST_FIELD_MISMATCH:Runtime maxRunTokens/)
  assert.deepEqual(readdirSync(path.join(f.root, 'state')), [])
})
it('Token v2 actual maintenance signature and one-shot test claim reject replay', win, () => {
  const f = fixture(); f.approve()
  const first = f.run('Invoke'); assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.match(first.stdout, /PASS_OFFLINE_SIMULATED_DISPATCH/); assert.match(first.stdout, /"realLauncherExecuted":false/)
  const replay = f.run('Invoke'); assert.equal(replay.status, 1); assert.match(replay.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
  assert.equal(readdirSync(path.join(f.root, 'state')).filter(n => n.endsWith('.claim.json')).length, 1)
  assert.deepEqual(readdirSync(path.join(f.candidate, 'deployment-evidence')), [])
})
for (const fault of ['signature', 'cross run', 'role starts', 'identity'] as const) it('Token v2 actual signed admission rejects before claim: ' + fault, win, () => {
  const f = fixture(); f.approve(fault === 'cross run' ? { runId: 'other' } : fault === 'role starts' ? { roleStarts: 1 } : {})
  if (fault === 'signature') {
    const file = path.join(f.root, 'TEST_ONLY_APPROVAL.json'), grant = JSON.parse(readFileSync(file, 'utf8'))
    grant.signatureBase64 = Buffer.alloc(384).toString('base64'); writeFileSync(file, JSON.stringify(grant))
  }
  if (fault === 'identity') { f.data.identity.sid = 'other'; f.save() }
  const result = f.run('Invoke'); assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /MAINTENANCE_(SIGNATURE_REJECTED|GRANT_BINDING_MISMATCH|IDENTITY_REJECTED)/)
  f.checkNoEffects()
})

const noExtensionKey = (grant: TokenTrialGrant) => { grant.extensionAuthority = { authorityId: grant.authorityId, extensible: false } }
for (const mode of ['keyless', 'historical-fixed', 'extensible'] as const) it('fixed-budget generated package/JIT/actual consumer accepts ' + mode, win, () => {
  const f = fixture(false, grant => {
    if (mode === 'keyless') noExtensionKey(grant)
    else grant.extensionAuthority.extensible = mode === 'extensible'
  })
  const original = readFileSync(path.join(f.output, jointFile))
  const result = f.run()
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(JSON.parse(result.stdout).status, 'PASS_OFFLINE_ACTUAL_TOKEN_CONTEXT')
  assert.deepEqual(readFileSync(path.join(f.candidate, jointFile)), original)
  const joint = JSON.parse(original.toString()), scope = JSON.parse(readFileSync(path.join(f.candidate, stage + 'SCOPE.json'), 'utf8'))
  assert.deepEqual(joint.feeGrant.extensionAuthority, f.grant.extensionAuthority)
  assert.deepEqual(scope.runtimeAuthorization.extensionAuthority, f.grant.extensionAuthority)
  const request = readFileSync(f.manifest.request.path, 'utf8')
  if (mode === 'keyless') {
    assert.doesNotMatch(request, /Extension keyId:|Extension publicKeySpki SHA256:|Extension key algorithm:/)
    assert.deepEqual(Object.keys(joint.feeGrant.extensionAuthority), ['authorityId', 'extensible'])
  } else {
    assert.match(request, /Extension keyId: offline-key/)
    assert.ok(request.includes('Extension publicKeySpki SHA256: ' + hash(joint.feeGrant.extensionAuthority.publicKeySpki)))
  }
  assert.ok(request.includes('Extension allowed dimensions: ' + (mode === 'extensible' ? 'maxRunTokens,maxSupervisorRequests,maxExecutorRequests,maxRunDurationMs' : 'NONE')))
  if (mode !== 'extensible') assert.match(request, /Budget extensions are disabled\./)
  assert.doesNotMatch(request, /Runtime fee|Runtime currency|Maximum fee:/)
  f.checkNoEffects()
})

const fixedFaults: Record<string, (j: any) => void> = {
  'enable without key': j => { j.feeGrant.extensionAuthority.extensible = true },
  'keyId only': j => { j.feeGrant.extensionAuthority.keyId = 'offline-key' },
  'SPKI only': j => { j.feeGrant.extensionAuthority.publicKeySpki = 'not-a-key' },
  'null keys': j => { Object.assign(j.feeGrant.extensionAuthority, { keyId: null, publicKeySpki: null }) },
  'invalid supplied key': j => { Object.assign(j.feeGrant.extensionAuthority, { keyId: 'offline-key', publicKeySpki: 'not-a-key' }) },
  'wrong identity': j => { j.feeGrant.extensionAuthority.authorityId = 'executor' },
  'cross Run': j => { j.feeGrant.runId = 'other' },
  'expired TTL': j => { j.feeGrant.expiresAt = '2020-01-01T00:00:00.000Z' },
  'wrong role': j => { j.feeGrant.roles.EXECUTOR.providerId = 'other' },
}
for (const [name, change] of Object.entries(fixedFaults)) it('fixed-budget actual consumer rejects before claim: ' + name, win, () => {
  const f = fixture(false, noExtensionKey)
  f.alter(jointFile, change)
  const result = f.run('Invoke')
  assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, /MAINTENANCE_(TOKEN|FORMAL)/)
  assert.deepEqual(readdirSync(path.join(f.root, 'state')), [])
  assert.deepEqual(readdirSync(path.join(f.candidate, 'deployment-evidence')), [])
})

for (const fault of ['scope mode', 'scope key', 'scope authority', 'permission', 'policy'] as const) it('fixed-budget actual consumer rejects bound ' + fault, win, () => {
  const f = fixture(false, noExtensionKey)
  if (fault === 'scope mode') f.alter(stage + 'SCOPE.json', s => { s.runtimeAuthorization.extensionAuthority.extensible = true })
  if (fault === 'scope key') f.alter(stage + 'SCOPE.json', s => { s.runtimeAuthorization.extensionAuthority.keyId = 'invented' })
  if (fault === 'scope authority') f.alter(stage + 'SCOPE.json', s => { s.runtimeAuthorization.extensionAuthority.authorityId = 'other' })
  if (fault === 'permission') f.alter(stage + 'SCOPE.json', s => { s.maximumPaidModelRequests = 1 })
  if (fault === 'policy') { f.data.policy.jointAuthorizationSha256 = '0'.repeat(64); f.save() }
  const result = f.run('Invoke')
  assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, /MAINTENANCE_/)
  assert.deepEqual(readdirSync(path.join(f.root, 'state')), [])
  assert.deepEqual(readdirSync(path.join(f.candidate, 'deployment-evidence')), [])
})

for (const fault of ['dimensions', 'keyId', 'digest', 'algorithm'] as const) it('fixed-budget actual consumer rejects inconsistent JIT ' + fault, win, () => {
  const f = fixture(false, noExtensionKey)
  let request = readFileSync(f.manifest.request.path, 'utf8')
  if (fault === 'dimensions') request = request.replace('Extension allowed dimensions: NONE', 'Extension allowed dimensions: maxRunTokens')
  else request += '- ' + ({ keyId: 'Extension keyId: invented', digest: 'Extension publicKeySpki SHA256: ' + '0'.repeat(64), algorithm: 'Extension key algorithm: Ed25519 SPKI' }[fault]) + '\n'
  writeFileSync(f.manifest.request.path, request)
  f.manifest.request.sha256 = hash(request); f.manifest.request.length = Buffer.byteLength(request)
  writeFileSync(path.join(f.candidate, 'CANDIDATE_MANIFEST.json'), JSON.stringify(f.manifest))
  f.data.requestSha256 = hash(request); f.save()
  const result = f.run('Invoke')
  assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, /MAINTENANCE_REQUEST_FIELD_(MISMATCH|UNEXPECTED):Extension/)
  f.checkNoEffects()
})

it('fixed-budget JIT rejects false-to-true change before candidate copy', win, () => {
  const f = generated(false, noExtensionKey), file = path.join(f.output, jointFile)
  const joint = JSON.parse(readFileSync(file, 'utf8'))
  joint.feeGrant.extensionAuthority.extensible = true
  writeFileSync(file, JSON.stringify(joint))
  const result = freeze(f)
  assert.equal(result.status, 1); assert.match(result.stderr, /MAINTENANCE_TOKEN_EXTENSION_KEY_REQUIRED/)
  assert.equal(existsSync(f.candidate), false)
})
