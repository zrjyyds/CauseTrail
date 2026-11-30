import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { canonicalJson } from '../src/integration/supervisor-contract-v1/semantics.js'
import { singleUserPowerShellProcessArgs } from '../src/multi-agent/single-user-authority-v2.js'
import { verifyDockerJointTaskGrantSignature, signDockerJointDelegatedAdmission,
  verifyDockerJointAdmissionSelfTestTaskGrantSignature, type DockerJointTaskBundle } from '../src/multi-agent/docker-joint-delegated-issuer.js'
import { SELF_TEST_PURPOSE, signDockerJointAdmissionSelfTest, inspectDockerJointAdmissionSelfTestRequest,
  type DockerJointAdmissionSelfTestBundle, type DockerJointAdmissionSelfTestRequest } from '../src/multi-agent/docker-joint-admission-self-test.js'

/** Bundle this fixed entry for protected deployment. Never imported by a model
 * or initialized from a caller-selected private key, policy, script or argv. */
const root = 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1'
const keyPath = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\keys\\docker-joint-delegated-ed25519.pem'
try {
  if (process.platform !== 'win32' || process.argv.length !== 2 || process.execArgv.length
    || process.env.NODE_OPTIONS || process.env.NODE_PATH || fileURLToPath(import.meta.url) !== root + '\\docker-joint-delegated-issuer.mjs') {
    throw new Error('DOCKER_JOINT_ISSUER_FIXED_INSTALLED_ENTRY_REQUIRED')
  }
  const command = "$ErrorActionPreference='Stop';Import-Module -Name '" + root
    + "\\CauseTrail.Maintenance.psm1';$s=Assert-CauseTrailDockerJointIssuerSource;if(Test-Path -LiteralPath '"
    + root + "\\single-user-v2-plan.json'){$s|Add-Member -NotePropertyName protectedPolicy -NotePropertyValue (Get-CauseTrailDockerJointIssuerPolicyV2)};$s|ConvertTo-Json -Compress -Depth 24"
  const observed = JSON.parse(execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 10000, maxBuffer: 65536, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32' } }))
  if (observed.state !== 'PROTECTED_ISSUER_SOURCE_OBSERVED' || observed.elevated !== true) throw new Error('DOCKER_JOINT_ISSUER_OS_SOURCE_REQUIRED')
  const policy = observed.protectedPolicy ?? JSON.parse(readFileSync(root + '\\controller-reuse-policy.json', 'utf8'))
  const config = policy.dockerJointAdmission.delegation
  if (config.privateKeyPath !== keyPath || process.execPath !== config.issuerNodePath
    || createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex') !== config.issuerScriptSha256) {
    throw new Error('DOCKER_JOINT_ISSUER_FIXED_SOURCE_PIN_REJECTED')
  }
  let input = ''
  for await (const chunk of process.stdin) {
    input += chunk.toString('utf8')
    if (Buffer.byteLength(input) > 1048576) throw new Error('DOCKER_JOINT_ISSUER_INPUT_LIMIT')
  }
  const inputValue = JSON.parse(input)
  if (inputValue.bundle?.taskGrant?.purpose === SELF_TEST_PURPOSE) {
    if (config.selfTestEnabled !== true) throw new Error('DOCKER_JOINT_SELF_TEST_NOT_ENABLED')
    const value = inputValue as { bundle: DockerJointAdmissionSelfTestBundle; request: DockerJointAdmissionSelfTestRequest }
    const taskRoot = config.taskGrantRoot + '\\' + value.bundle.taskGrant.grantId
    const envelopeBytes = readFileSync(taskRoot + '\\task-grant.json')
    const grant = verifyDockerJointAdmissionSelfTestTaskGrantSignature(JSON.parse(envelopeBytes.toString('utf8')), { ...policy, issuer: config.issuer })
    if (canonicalJson(grant) !== canonicalJson(value.bundle.taskGrant)
      || createHash('sha256').update(envelopeBytes).digest('hex') !== value.request.taskGrantDigest
      || value.bundle.taskGrantDigest !== value.request.taskGrantDigest) throw new Error('DOCKER_JOINT_SELF_TEST_TASK_SOURCE_REJECTED')
    for (const [name, expected] of Object.entries(grant.pins)) {
      if (createHash('sha256').update(readFileSync(taskRoot + '\\' + name)).digest('hex') !== expected) throw new Error('DOCKER_JOINT_SELF_TEST_INPUT_SOURCE_REJECTED')
    }
    inspectDockerJointAdmissionSelfTestRequest(value.bundle, value.request)
    const privateBytes = readFileSync(keyPath)
    try { process.stdout.write(JSON.stringify(signDockerJointAdmissionSelfTest(value.bundle, value.request, privateBytes))) }
    finally { privateBytes.fill(0) }
  } else {
  const value = inputValue as { bundle: DockerJointTaskBundle; request: { admission: { scope: { workspace: { root: string; identity: string } } }; candidateSource: string; proposal: unknown; taskGrantDigest: string;
    workspaceObservation: { root: string; dev: string; ino: string; identity: string } } }
  const taskRoot = config.taskGrantRoot + '\\' + value.bundle.taskGrant.grantId
  const envelopeBytes = readFileSync(taskRoot + '\\task-grant.json')
  const grant = verifyDockerJointTaskGrantSignature(JSON.parse(envelopeBytes.toString('utf8')), { ...policy, issuer: config.issuer })
  if (canonicalJson(grant) !== canonicalJson(value.bundle.taskGrant)
    || createHash('sha256').update(envelopeBytes).digest('hex') !== value.request.taskGrantDigest
    || value.bundle.taskGrantDigest !== value.request.taskGrantDigest) throw new Error('DOCKER_JOINT_ISSUER_TASK_SOURCE_REJECTED')
  const workspace = value.request.workspaceObservation, actual = lstatSync(workspace.root, { bigint: true })
  if (!actual.isDirectory() || actual.isSymbolicLink() || realpathSync(workspace.root) !== workspace.root
    || workspace.root !== value.bundle.security.paths.workspaceRoot || actual.dev.toString() !== workspace.dev || actual.ino.toString() !== workspace.ino
    || workspace.identity !== value.request.admission.scope.workspace.identity) throw new Error('DOCKER_JOINT_ISSUER_WORKSPACE_SOURCE_CHANGED')
  const privateBytes = readFileSync(keyPath)
  try { process.stdout.write(JSON.stringify(signDockerJointDelegatedAdmission(value.bundle, value.request, privateBytes))) }
  finally { privateBytes.fill(0) }
  }
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'DOCKER_JOINT_ISSUER_FAILED').split(/[\r\n]/)[0] + '\n')
  process.exitCode = 1
}
