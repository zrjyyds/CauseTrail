import { constants, createHash, createPublicKey, verify } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import { SINGLE_USER_AUTHORITY_V2, singleUserProfileSchema, singleUserRequesterSchema, singleUserInspectionSchema,
  inspectSingleUserRequester, inspectSingleUserInspectionContent, singleUserPowerShellProcessArgs } from './single-user-authority-v2.js'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { inspectWindowsLinuxDockerWorkerDeployment, type WindowsLinuxDockerWorkerDeployment } from '../execution/windows-linux-docker-bridge.js'
import type { ValidatorReadOnlyAssetManifest } from './validator-trusted-execution.js'
import { inspectDockerJointDelegatedTaskBundle, inspectDockerJointDelegatedAdmission,
  type DockerJointTaskBundle } from './docker-joint-delegated-issuer.js'
import { isCodingV2Admission, type CodingV2Admission, type CodingV2SignedAuthorization } from './coding-authorization-v2.js'
import { SELF_TEST_PURPOSE, remainingDockerJointAdmissionSelfTestMs,
  inspectDockerJointAdmissionSelfTestBundle, createDockerJointAdmissionSelfTestRequest,
  verifyDockerJointAdmissionSelfTestAuthorization, type DockerJointAdmissionSelfTestBundle } from './docker-joint-admission-self-test.js'

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const relativeFile = z.string().regex(/^[A-Za-z0-9_@./+-]+$/).refine(value =>
  !path.isAbsolute(value) && value.split('/').every(part => part && part !== '.' && part !== '..'))
const installationSchema = z.object({
  protocol: z.literal('causetrail-controller-installation-v1'),
  versionId: identifier, root: z.string(), controllerEntry: relativeFile,
  files: z.array(z.object({ path: relativeFile, sha256: digest,
    bytes: z.number().int().min(0).max(128 * 1024 * 1024) }).strict()).min(1).max(1024),
}).strict()
const bindingSchema = z.object({
  protocol: z.literal('causetrail-controller-run-binding-v1'),
  installationDigest: digest, taskId: identifier, runId: identifier, taskDigest: digest, runRoot: z.string(),
}).strict()
const runContractSchema = z.object({
  protocol: z.literal('causetrail-controller-run-contract-v1'),
  bindingDigest: digest, authorizationDigest: digest, tokenGrantDigest: digest, policyDigest: digest,
}).strict()

export type ControllerInstallation = Readonly<Omit<z.infer<typeof installationSchema>, 'files'> & {
  files: readonly Readonly<z.infer<typeof installationSchema>['files'][number]>[]
}>
export type ControllerRunBinding = Readonly<z.infer<typeof bindingSchema>>
export type ControllerRunContract = Readonly<z.infer<typeof runContractSchema>>
type RunTask = Readonly<{ taskId: string; runId: string }>

const scope = Object.freeze({ scope: 'ORDINARY_SOURCE_COMPATIBILITY_ONLY' as const,
  formalAcceptance: 'NOT_VERIFIED' as const, liveEnabled: false as const })

function absoluteRoot(root: string): void {
  if (!path.isAbsolute(root) || path.resolve(root) !== root) throw new Error('CONTROLLER_ABSOLUTE_ROOT_REQUIRED')
}

async function regularPath(filename: string, directory: boolean) {
  absoluteRoot(filename)
  let cursor = path.parse(filename).root
  for (const part of path.relative(cursor, filename).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    if ((await lstat(cursor)).isSymbolicLink()) throw new Error('CONTROLLER_LINK_REJECTED')
  }
  const stat = await lstat(filename)
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    || await realpath(filename) !== filename) throw new Error('CONTROLLER_REGULAR_PATH_REQUIRED')
  return stat
}

async function pinFile(root: string, relative: string) {
  relativeFile.parse(relative)
  const filename = path.join(root, relative)
  const before = await regularPath(filename, false)
  if (before.size > 128 * 1024 * 1024) throw new Error('CONTROLLER_FILE_TOO_LARGE')
  const bytes = await readFile(filename), after = await regularPath(filename, false)
  if (bytes.length !== before.size || before.size !== after.size || before.ino !== after.ino
    || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error('CONTROLLER_FILE_CHANGED')
  }
  return Object.freeze({ path: relative, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') })
}

/** Content inventory only; this does not install files or mint deployment authority. */
export async function createControllerInstallation(options: Readonly<{
  versionId: string; root: string; controllerEntry: string; files: readonly string[]
}>): Promise<ControllerInstallation> {
  identifier.parse(options.versionId); relativeFile.parse(options.controllerEntry)
  await regularPath(options.root, true)
  if (options.files.length < 1 || options.files.length > 1024
    || new Set(options.files.map(file => file.toLowerCase())).size !== options.files.length
    || !options.files.includes(options.controllerEntry)) throw new Error('CONTROLLER_CODE_FILES_REJECTED')
  const files = []
  let total = 0
  for (const file of [...options.files].sort()) {
    const pin = await pinFile(options.root, file)
    total += pin.bytes
    if (total > 256 * 1024 * 1024) throw new Error('CONTROLLER_INSTALLATION_TOO_LARGE')
    files.push(pin)
  }
  return Object.freeze({ protocol: 'causetrail-controller-installation-v1', versionId: options.versionId,
    root: options.root, controllerEntry: options.controllerEntry, files: Object.freeze(files) })
}

export async function inspectControllerInstallation(installation: ControllerInstallation, expectedDigest: string) {
  const checked = installationSchema.parse(installation)
  if (sha256Canonical(checked) !== digest.parse(expectedDigest)) throw new Error('CONTROLLER_INSTALLATION_DIGEST_REJECTED')
  const observed = await createControllerInstallation({ ...checked, files: checked.files.map(file => file.path) })
  if (sha256Canonical(observed) !== expectedDigest) throw new Error('CONTROLLER_INSTALLATION_CONTENT_CHANGED')
  return Object.freeze({ ...scope, status: 'CONTROLLER_CONTENT_VERIFIED' as const, installationDigest: expectedDigest })
}

function overlaps(left: string, right: string): boolean {
  const inside = (root: string, other: string) => {
    const relative = path.relative(root, other)
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  }
  return inside(left, right) || inside(right, left)
}

async function inspectRunLocation(installation: ControllerInstallation, binding: ControllerRunBinding,
  existingRuns: readonly ControllerRunBinding[]): Promise<void> {
  await regularPath(binding.runRoot, true)
  if (overlaps(installation.root, binding.runRoot)) throw new Error('CONTROLLER_RUN_INSTALLATION_OVERLAP')
  for (const item of existingRuns) {
    const other = bindingSchema.parse(item)
    absoluteRoot(other.runRoot)
    if (other.runId === binding.runId || overlaps(other.runRoot, binding.runRoot)) {
      throw new Error('CONTROLLER_RUN_REUSE_OR_OVERLAP')
    }
  }
}

export async function bindControllerRun(options: Readonly<{
  installation: ControllerInstallation; installationDigest: string; task: RunTask; runRoot: string;
  existingRuns: readonly ControllerRunBinding[]
}>): Promise<ControllerRunBinding> {
  await inspectControllerInstallation(options.installation, options.installationDigest)
  const binding = bindingSchema.parse({ protocol: 'causetrail-controller-run-binding-v1',
    installationDigest: options.installationDigest, taskId: options.task.taskId, runId: options.task.runId,
    taskDigest: sha256Canonical(options.task), runRoot: options.runRoot })
  await inspectRunLocation(options.installation, binding, options.existingRuns)
  return Object.freeze(binding)
}

/** Known runs are caller supplied; this is neither a global registry nor run authorization. */
export async function inspectControllerRunBinding(options: Readonly<{
  installation: ControllerInstallation; installationDigest: string; binding: ControllerRunBinding; task: RunTask;
  existingRuns: readonly ControllerRunBinding[]
}>) {
  await inspectControllerInstallation(options.installation, options.installationDigest)
  const binding = bindingSchema.parse(options.binding)
  if (binding.installationDigest !== options.installationDigest || binding.taskId !== options.task.taskId
    || binding.runId !== options.task.runId || binding.taskDigest !== sha256Canonical(options.task)) {
    throw new Error('CONTROLLER_RUN_BINDING_REJECTED')
  }
  await inspectRunLocation(options.installation, binding, options.existingRuns)
  return Object.freeze({ ...scope, status: 'CONTROLLER_RUN_BINDING_VERIFIED' as const,
    installationDigest: options.installationDigest, taskId: binding.taskId, runId: binding.runId })
}

/** Pins an ordinary Run contract; neither content pins nor this record grant installation trust or LIVE authority. */
export function pinControllerRunContract(binding: ControllerRunBinding, observed: Readonly<{
  authorization: unknown; tokenGrant: unknown; policy: unknown
}>): ControllerRunContract {
  return Object.freeze(runContractSchema.parse({ protocol: 'causetrail-controller-run-contract-v1',
    bindingDigest: sha256Canonical(bindingSchema.parse(binding)),
    authorizationDigest: sha256Canonical(observed.authorization), tokenGrantDigest: sha256Canonical(observed.tokenGrant),
    policyDigest: sha256Canonical(observed.policy) }))
}

export function inspectControllerRunContract(contract: ControllerRunContract, binding: ControllerRunBinding,
  observed: Parameters<typeof pinControllerRunContract>[1]): void {
  if (sha256Canonical(runContractSchema.parse(contract)) !== sha256Canonical(pinControllerRunContract(binding, observed))) {
    throw new Error('CONTROLLER_RUN_CONTRACT_REJECTED')
  }
}

const stableInstallationRequestSchema = z.object({
  protocol: z.literal('causetrail-controller-stable-install-request-v1'),
  versionId: identifier, target: z.string(), controllerEntry: relativeFile,
  installationDigest: digest, filesDigest: digest, stagedInventoryDigest: digest,
  buildDigest: digest, frozenPackageDigest: digest, freezeIndexDigest: digest, reviewPackageDigest: digest,
  accessPolicyDigest: digest, integrityPolicyDigest: digest, moduleGraphDigest: digest, readbackPolicyDigest: digest,
}).strict()
export type ControllerStableInstallationRequest = Readonly<z.infer<typeof stableInstallationRequestSchema>>
type StablePackagePins = Pick<ControllerStableInstallationRequest, 'frozenPackageDigest'
  | 'freezeIndexDigest' | 'reviewPackageDigest' | 'accessPolicyDigest' | 'integrityPolicyDigest'
  | 'moduleGraphDigest' | 'readbackPolicyDigest'>

/** A staging inventory is transformed into the expected stable target inventory.
 * Neither a content digest nor a reviewer signature proves installed ACLs or ReadBack. */
export async function prepareControllerStableInstallation(options: Readonly<{
  stagedInstallation: ControllerInstallation; stagedInventoryDigest: string;
  buildContract: Readonly<Record<string, unknown>>; pins: StablePackagePins
}>) {
  await inspectControllerInstallation(options.stagedInstallation, options.stagedInventoryDigest)
  const staged = installationSchema.parse(options.stagedInstallation)
  const target = 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-' + staged.versionId
  const installation = Object.freeze({ ...staged, root: target,
    files: Object.freeze(staged.files.map(file => Object.freeze(file))) })
  const request = Object.freeze(stableInstallationRequestSchema.parse({
    ...options.pins, buildDigest: sha256Canonical(options.buildContract),
    protocol: 'causetrail-controller-stable-install-request-v1', versionId: staged.versionId,
    target, controllerEntry: staged.controllerEntry, installationDigest: sha256Canonical(installation),
    filesDigest: sha256Canonical(installation.files), stagedInventoryDigest: options.stagedInventoryDigest,
  }))
  return Object.freeze({ ...scope, status: 'STABLE_INSTALLATION_PACKAGE_PREPARED' as const,
    request, requestDigest: sha256Canonical(request), installation,
    frozenFiles: Object.freeze({
      'installation.json': canonicalJson(installation),
      'installation-request.json': canonicalJson(request),
      'build-contract.json': canonicalJson(options.buildContract),
    }) })
}

async function readControllerContentFile(filename: string, limit: number): Promise<Buffer> {
  const before = await regularPath(filename, false)
  if (before.size > limit) throw new Error('CONTROLLER_CONTENT_FILE_TOO_LARGE')
  const bytes = await readFile(filename), after = await regularPath(filename, false)
  if (bytes.length !== before.size || before.size !== after.size || before.ino !== after.ino
    || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error('CONTROLLER_CONTENT_FILE_CHANGED')
  }
  return bytes
}

function parseControllerJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

/** Reads the frozen package and its actual code bytes. The expected request pin
 * identifies content; only the reviewed maintenance consumer may deploy it. */
export async function inspectControllerStableInstallationPackage(options: Readonly<{
  packageRoot: string; expectedRequestDigest: string
}>) {
  await regularPath(options.packageRoot, true)
  const buffers = await Promise.all(['installation.json', 'installation-request.json', 'build-contract.json']
    .map(file => readControllerContentFile(path.join(options.packageRoot, file), 1024 * 1024)))
  const values = buffers.map(bytes => {
    const value = parseControllerJson(bytes)
    if (!bytes.equals(Buffer.from(canonicalJson(value)))) throw new Error('CONTROLLER_PACKAGE_CANONICAL_BYTES_REQUIRED')
    return value
  })
  const installation = installationSchema.parse(values[0]), request = stableInstallationRequestSchema.parse(values[1])
  const build = z.record(z.string(), z.unknown()).parse(values[2])
  const target = 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-' + request.versionId
  if (sha256Canonical(request) !== digest.parse(options.expectedRequestDigest)
    || request.installationDigest !== sha256Canonical(installation) || request.target !== target
    || installation.root !== target || installation.versionId !== request.versionId
    || installation.controllerEntry !== request.controllerEntry || request.filesDigest !== sha256Canonical(installation.files)
    || request.buildDigest !== sha256Canonical(build)) throw new Error('CONTROLLER_PACKAGE_BINDING_REJECTED')
  const names = installation.files.map(file => file.path)
  if (!names.includes(installation.controllerEntry) || new Set(names.map(file => file.toLowerCase())).size !== names.length
    || canonicalJson(names) !== canonicalJson([...names].sort())) throw new Error('CONTROLLER_PACKAGE_FILES_REJECTED')
  const metadataPins = { 'staged-installation.json': request.stagedInventoryDigest,
    'frozen-package.json': request.frozenPackageDigest, 'FREEZE_INDEX.json': request.freezeIndexDigest,
    'REVIEW_INDEX.json': request.reviewPackageDigest, 'access-policy.json': request.accessPolicyDigest,
    'integrity-policy.json': request.integrityPolicyDigest, 'module-graph.json': request.moduleGraphDigest,
    'readback-policy.json': request.readbackPolicyDigest }
  const metadata: Record<string, string> = {}
  for (const [file, expected] of Object.entries(metadataPins)) {
    const bytes = await readControllerContentFile(path.join(options.packageRoot, file), 1024 * 1024)
    const observed = createHash('sha256').update(bytes).digest('hex')
    if (observed !== expected) throw new Error('CONTROLLER_PACKAGE_METADATA_CHANGED:' + file)
    const value = parseControllerJson(bytes)
    if (file === 'staged-installation.json') {
      const staged = installationSchema.parse(value)
      if (!bytes.equals(Buffer.from(canonicalJson(staged))) || staged.versionId !== installation.versionId
        || staged.controllerEntry !== installation.controllerEntry
        || canonicalJson(staged.files) !== canonicalJson(installation.files)) {
        throw new Error('CONTROLLER_PACKAGE_STAGING_BINDING_REJECTED')
      }
    }
    metadata[file] = observed
  }
  const codeRoot = path.join(options.packageRoot, 'code')
  await regularPath(codeRoot, true)
  let total = 0
  for (const expected of installation.files) {
    const observed = await pinFile(codeRoot, expected.path)
    total += observed.bytes
    if (total > 256 * 1024 * 1024 || canonicalJson(observed) !== canonicalJson(expected)) {
      throw new Error('CONTROLLER_PACKAGE_CODE_CHANGED')
    }
  }
  return Object.freeze({ ...scope, status: 'STABLE_INSTALLATION_PACKAGE_CONTENT_VERIFIED' as const,
    request: Object.freeze(request), installation: Object.freeze({ ...installation,
      files: Object.freeze(installation.files.map(file => Object.freeze(file))) }),
    requestDigest: options.expectedRequestDigest,
    rawSha256: Object.freeze({ installation: createHash('sha256').update(buffers[0]).digest('hex'),
      request: createHash('sha256').update(buffers[1]).digest('hex'),
      build: createHash('sha256').update(buffers[2]).digest('hex'), metadata: Object.freeze(metadata) }) })
}

const maintenanceApprovalSchema = z.object({ purpose: z.literal('CAUSETRAIL_HOST_MAINTENANCE_V1'),
  environment: z.literal('PRODUCTION'), approvalId: z.string().regex(/^[a-f0-9]{32}$/),
  keyId: z.string().regex(/^maintenance-[A-Za-z0-9-]+$/), hostId: z.string().regex(/^[a-f0-9]{32}$/),
  maintenanceSid: z.string().regex(/^S-1-5-21-(\d+-){3}\d+$/),
  operation: z.literal('DEPLOY_FROZEN_REUSABLE_CONTROLLER_V1'),
  maxUses: z.literal(1), retries: z.literal(0), roleStarts: z.literal(0), paidRequests: z.literal(0),
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(),
  requestDigest: digest, installationRequest: stableInstallationRequestSchema,
}).strict()
export type ControllerStableMaintenanceApproval = Readonly<z.infer<typeof maintenanceApprovalSchema>>

export function prepareControllerStableMaintenanceApproval(request: ControllerStableInstallationRequest,
  authority: Pick<ControllerStableMaintenanceApproval, 'approvalId' | 'keyId' | 'hostId' | 'maintenanceSid' | 'issuedAt' | 'expiresAt'>
): ControllerStableMaintenanceApproval {
  const checked = stableInstallationRequestSchema.parse(request)
  if (checked.target !== 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-' + checked.versionId) {
    throw new Error('CONTROLLER_STABLE_TARGET_REJECTED')
  }
  return Object.freeze(maintenanceApprovalSchema.parse({ ...authority, purpose: 'CAUSETRAIL_HOST_MAINTENANCE_V1',
    environment: 'PRODUCTION', operation: 'DEPLOY_FROZEN_REUSABLE_CONTROLLER_V1', maxUses: 1,
    retries: 0, roleStarts: 0, paidRequests: 0, requestDigest: sha256Canonical(checked), installationRequest: checked }))
}

function canonicalBase64(value: string): Buffer {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('CONTROLLER_MAINTENANCE_GRANT_ENCODING_REJECTED')
  return bytes
}

/** Reuses the installed maintenance RSA envelope format. A caller-supplied public
 * key is a content pin only; this function never returns a formal capability. */
export function inspectControllerStableMaintenanceApprovalContent(options: Readonly<{
  envelope: unknown; expected: ControllerStableMaintenanceApproval
  publicKey: Readonly<{ modulus: string; exponent: string }>; publicKeySha256: string; now?: number
}>) {
  const envelope = z.object({ schema: z.literal('causetrail.maintenance.grant.v1'),
    payloadBase64: z.string().max(44000), signatureBase64: z.string().max(4096) }).strict().parse(options.envelope)
  const modulus = canonicalBase64(options.publicKey.modulus), exponent = canonicalBase64(options.publicKey.exponent)
  const keyDigest = createHash('sha256').update('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n'
    + options.publicKey.modulus + '\n' + options.publicKey.exponent).digest('hex')
  if (modulus.length < 384 || keyDigest !== digest.parse(options.publicKeySha256)) {
    throw new Error('CONTROLLER_MAINTENANCE_KEY_REJECTED')
  }
  const bytes = canonicalBase64(envelope.payloadBase64), signature = canonicalBase64(envelope.signatureBase64)
  if (bytes.length > 32768 || bytes.includes(0)) throw new Error('CONTROLLER_MAINTENANCE_GRANT_ENCODING_REJECTED')
  const key = createPublicKey({ key: { kty: 'RSA', n: modulus.toString('base64url'), e: exponent.toString('base64url') }, format: 'jwk' })
  if (!verify('sha256', bytes, { key, padding: constants.RSA_PKCS1_PADDING }, signature)) {
    throw new Error('CONTROLLER_MAINTENANCE_SIGNATURE_REJECTED')
  }
  const payload = maintenanceApprovalSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  const expected = maintenanceApprovalSchema.parse(options.expected)
  if (sha256Canonical(payload) !== sha256Canonical(expected)
    || payload.requestDigest !== sha256Canonical(payload.installationRequest)
    || payload.installationRequest.target !== 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-'
      + payload.installationRequest.versionId) throw new Error('CONTROLLER_MAINTENANCE_BINDING_REJECTED')
  const now = options.now ?? Date.now()
  if (Date.parse(payload.issuedAt) > now || Date.parse(payload.expiresAt) <= now
    || Date.parse(payload.issuedAt) >= Date.parse(payload.expiresAt)) throw new Error('CONTROLLER_MAINTENANCE_APPROVAL_EXPIRED')
  return Object.freeze({ ...scope, status: 'CONTENT_VERIFIED_NOT_AUTHORITY' as const,
    approvalDigest: sha256Canonical(payload), requestDigest: payload.requestDigest })
}

/** Fixed consumer contract for a future reviewed module deployment. The current
 * installed module exports none of these APIs; no ordinary JSON can enable it. */
export const CONTROLLER_PROTECTED_REUSE_CONSUMER = Object.freeze({
  protocol: 'causetrail-controller-protected-consumer-v1', status: 'NOT_ENABLED',
  executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  module: 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1\\CauseTrail.Maintenance.psm1',
  controlRoot: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1',
  readback: 'Get-CauseTrailReusableInstallationReadback',
  claim: 'Invoke-CauseTrailReusableControllerRunClaim',
  assertCurrent: 'Assert-CauseTrailReusableControllerRunCurrent',
  revoke: 'Revoke-CauseTrailReusableControllerRun',
  formalAcceptance: 'NOT_VERIFIED',
})

export function loadProtectedReusableControllerInstallation(): never {
  throw new Error('CONTROLLER_PROTECTED_REUSE_CONSUMER_NOT_DEPLOYED')
}

export function prepareProtectedControllerReadbackInvocation(installationDigest: string) {
  digest.parse(installationDigest)
  const command = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';Import-Module -Name '"
    + CONTROLLER_PROTECTED_REUSE_CONSUMER.module + "' -ErrorAction Stop;Get-CauseTrailReusableInstallationReadback -InstallationDigest '"
    + installationDigest + "'|ConvertTo-Json -Compress -Depth 16"
  return Object.freeze({ executable: CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    args: Object.freeze(['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64')]),
    installationDigest, executionPermitted: false as const, status: 'NOT_ENABLED' as const })
}

const protectedReadbackSchema = z.object({ schema: z.literal('causetrail.controller.reusable.readback.v1'),
  installationDigest: digest, versionId: identifier, root: z.string(), requestDigest: digest,
  dispatchDigest: digest, maintenanceGrantDigest: digest, accessReadbackDigest: digest,
  readbackSid: z.string().regex(/^S-1-5-21-(\d+-){3}\d+$/), observedAt: z.string().datetime(),
  filesVerified: z.number().int().min(1).max(1024),
  state: z.literal('CONTENT_AND_ACL_OBSERVED_INDEPENDENT_PUBLICATION_REQUIRED'),
  formalAcceptance: z.literal('NOT_VERIFIED'),
}).strict()
type ControllerReadbackContentExpectation = Readonly<{
  expectedSha256: string; installation: ControllerInstallation; requestDigest: string;
  dispatchDigest: string; maintenanceGrantDigest: string; accessReadbackDigest: string; readbackSid: string
}>

/** A captured ReadBack can be decoded and bound, but its JSON and caller pins
 * cannot prove protected publication, current permissions, or installation authority. */
export function inspectControllerProtectedReadbackContent(options: ControllerReadbackContentExpectation & Readonly<{
  bytes: Uint8Array
}>) {
  const bytes = Buffer.from(options.bytes)
  if (bytes.length > 65536 || createHash('sha256').update(bytes).digest('hex') !== digest.parse(options.expectedSha256)) {
    throw new Error('CONTROLLER_READBACK_BYTES_REJECTED')
  }
  const record = protectedReadbackSchema.parse(parseControllerJson(bytes))
  const installation = installationSchema.parse(options.installation)
  if (record.installationDigest !== sha256Canonical(installation) || record.root !== installation.root
    || record.root !== 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-' + record.versionId
    || record.versionId !== installation.versionId || record.filesVerified !== installation.files.length
    || record.requestDigest !== digest.parse(options.requestDigest)
    || record.dispatchDigest !== digest.parse(options.dispatchDigest)
    || record.maintenanceGrantDigest !== digest.parse(options.maintenanceGrantDigest)
    || record.accessReadbackDigest !== digest.parse(options.accessReadbackDigest)
    || record.readbackSid !== options.readbackSid
    || record.readbackSid === 'S-1-5-21-4275230604-61085315-700931950-1001') {
    throw new Error('CONTROLLER_READBACK_BINDING_REJECTED')
  }
  return Object.freeze({ ...scope, status: 'CONTENT_VERIFIED_NOT_AUTHORITY' as const,
    record: Object.freeze(record), readbackSha256: options.expectedSha256,
    protectedPublication: 'NOT_VERIFIED' as const, currentPermissions: 'NOT_VERIFIED' as const })
}

export async function loadControllerProtectedReadbackContent(options: ControllerReadbackContentExpectation & Readonly<{
  filename: string
}>) {
  const bytes = await readControllerContentFile(options.filename, 65536)
  return inspectControllerProtectedReadbackContent({ ...options, bytes })
}

const protectedRunStateSchema = z.object({ protocol: z.literal('causetrail-controller-protected-run-state-v1'),
  taskId: identifier, runId: identifier, grantId: z.string().uuid(), authorizationId: z.string().min(1).max(200),
  installationDigest: digest, independentReadbackDigest: digest, bindingDigest: digest, contractDigest: digest,
  securityScopeDigest: digest, runtimeDigest: digest, workerDeploymentDigest: digest, requestDigest: digest,
  tokenGrantDigest: digest, issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), maximumUses: z.literal(1),
}).strict()
export type ControllerProtectedRunStateRequest = Readonly<z.infer<typeof protectedRunStateSchema>>

/** Input for the protected state issuer, not a claim receipt. Persistent anti-replay
 * still requires the fixed installed authority to verify the actual admission source. */
export function prepareControllerProtectedRunStateRequest(options: Readonly<{
  binding: ControllerRunBinding; contract: ControllerRunContract;
  request: Omit<ControllerProtectedRunStateRequest, 'protocol' | 'taskId' | 'runId' | 'installationDigest'
    | 'bindingDigest' | 'contractDigest' | 'tokenGrantDigest' | 'maximumUses'>; now?: number
}>) {
  const binding = bindingSchema.parse(options.binding), contract = runContractSchema.parse(options.contract)
  if (contract.bindingDigest !== sha256Canonical(binding)) throw new Error('CONTROLLER_PROTECTED_RUN_BINDING_REJECTED')
  const request = protectedRunStateSchema.parse({ ...options.request,
    protocol: 'causetrail-controller-protected-run-state-v1', taskId: binding.taskId, runId: binding.runId,
    installationDigest: binding.installationDigest, bindingDigest: sha256Canonical(binding),
    contractDigest: sha256Canonical(contract), tokenGrantDigest: contract.tokenGrantDigest, maximumUses: 1 })
  const now = options.now ?? Date.now()
  if (Date.parse(request.issuedAt) > now || Date.parse(request.expiresAt) <= now
    || Date.parse(request.issuedAt) >= Date.parse(request.expiresAt)) throw new Error('CONTROLLER_PROTECTED_RUN_EXPIRED')
  return Object.freeze({ ...scope, status: 'PROTECTED_RUN_STATE_REQUEST_ONLY' as const,
    request: Object.freeze(request), stateRequestDigest: sha256Canonical(request) })
}

const dockerJointScopeSchema = protectedRunStateSchema.omit({ protocol: true, authorizationId: true,
  requestDigest: true, issuedAt: true, expiresAt: true }).extend({
  protocol: z.literal('causetrail-docker-joint-controller-scope-v1'), validatorAssetManifestDigest: digest, testManifestDigest: digest,
}).strict()

/** This pre-request scope avoids a cycle through the final request nonce and
 * signed envelope. formal.docker.runGrantDigest pins these canonical bytes. */
export function prepareDockerJointControllerAuthorizationScope(options: Readonly<{
  binding: ControllerRunBinding; contract: ControllerRunContract; grantId: string;
  independentReadbackDigest: string; securityScopeDigest: string; runtimeDigest: string;
  workerDeploymentDigest: string; validatorAssetManifestDigest: string; testManifestDigest: string
}>) {
  const binding = bindingSchema.parse(options.binding), contract = runContractSchema.parse(options.contract)
  if (contract.bindingDigest !== sha256Canonical(binding)) throw new Error('CONTROLLER_DOCKER_SCOPE_BINDING_REJECTED')
  const value = dockerJointScopeSchema.parse({ protocol: 'causetrail-docker-joint-controller-scope-v1',
    taskId: binding.taskId, runId: binding.runId, grantId: options.grantId,
    installationDigest: binding.installationDigest, independentReadbackDigest: options.independentReadbackDigest,
    bindingDigest: sha256Canonical(binding), contractDigest: sha256Canonical(contract),
    securityScopeDigest: options.securityScopeDigest, runtimeDigest: options.runtimeDigest,
    workerDeploymentDigest: options.workerDeploymentDigest, tokenGrantDigest: contract.tokenGrantDigest,
    validatorAssetManifestDigest: options.validatorAssetManifestDigest, testManifestDigest: options.testManifestDigest, maximumUses: 1 })
  const bytes = canonicalJson(value)
  return Object.freeze({ ...scope, status: 'DOCKER_JOINT_SCOPE_CONTENT_PREPARED' as const,
    scope: Object.freeze(value), bytes, runGrantDigest: sha256Canonical(value) })
}

const legacyDockerRequesterSchema = z.object({ pid: z.number().int().positive(), startTimeTicks: z.string().regex(/^\d{16,20}$/),
  sessionId: z.number().int().min(0), windowsSid: z.literal('S-1-5-21-4275230604-61085315-700931950-1001') }).strict()
const dockerRequesterSchema = z.union([legacyDockerRequesterSchema, singleUserRequesterSchema])
export type DockerJointControllerRequester = Readonly<z.infer<typeof dockerRequesterSchema>>
const dockerJointGrantSchema = z.object({ schema: z.literal('causetrail.docker-joint.run-grant.v1'),
  purpose: z.literal('DOCKER_JOINT_E2E_V1'), environment: z.literal('PRODUCTION'),
  approvalId: z.string().regex(/^[a-f0-9]{32}$/), keyId: z.string().regex(/^maintenance-[A-Za-z0-9-]+$/),
  hostId: z.string().regex(/^[a-f0-9]{32}$/), scopeDigest: digest, admissionSha256: digest,
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), maximumUses: z.literal(1),
  decision: z.enum(['APPROVE', 'REVOKE']), requester: dockerRequesterSchema, request: protectedRunStateSchema,
}).strict()
export type DockerJointControllerRunGrant = Readonly<z.infer<typeof dockerJointGrantSchema>>

/** Reviewed issuer input only. Production RSA signing stays in existing custody. */
export function prepareDockerJointControllerRunGrant(options: Readonly<{
  payload: DockerJointControllerRunGrant; scopeBytes: Uint8Array; admissionBytes: Uint8Array; now?: number
}>) {
  const payload = dockerJointGrantSchema.parse(options.payload)
  const scopeBytes = Buffer.from(options.scopeBytes), admissionBytes = Buffer.from(options.admissionBytes)
  if (scopeBytes.length > 65536 || admissionBytes.length > 131072
    || createHash('sha256').update(scopeBytes).digest('hex') !== payload.scopeDigest
    || createHash('sha256').update(admissionBytes).digest('hex') !== payload.admissionSha256) {
    throw new Error('CONTROLLER_DOCKER_RUN_GRANT_BYTES_REJECTED')
  }
  const scoped = dockerJointScopeSchema.parse(parseControllerJson(scopeBytes))
  if (!scopeBytes.equals(Buffer.from(canonicalJson(scoped)))) throw new Error('CONTROLLER_DOCKER_SCOPE_CANONICAL_REQUIRED')
  for (const [key, value] of Object.entries(scoped)) {
    if (!['protocol', 'validatorAssetManifestDigest', 'testManifestDigest'].includes(key)
      && payload.request[key as keyof typeof payload.request] !== value) throw new Error('CONTROLLER_DOCKER_RUN_GRANT_SCOPE_REJECTED')
  }
  const admission = z.object({ digest, hostId: z.string().uuid(), nonce: z.string().uuid(),
    purpose: z.literal('DOCKER_JOINT_E2E_V1'),
    scope: z.object({ taskId: identifier, runId: identifier }).passthrough(),
    formal: z.object({ docker: z.object({ runGrantDigest: digest }).passthrough() }).passthrough(),
  }).passthrough().parse(parseControllerJson(admissionBytes))
  if (admission.digest !== payload.request.requestDigest || admission.scope.taskId !== payload.request.taskId
    || admission.scope.runId !== payload.request.runId || admission.formal.docker.runGrantDigest !== payload.scopeDigest) {
    throw new Error('CONTROLLER_DOCKER_RUN_GRANT_ADMISSION_REJECTED')
  }
  const now = options.now ?? Date.now(), start = Date.parse(payload.issuedAt), end = Date.parse(payload.expiresAt)
  if (!(start <= now && now < end && start < end) || start < Date.parse(payload.request.issuedAt)
    || end > Date.parse(payload.request.expiresAt)) throw new Error('CONTROLLER_DOCKER_RUN_GRANT_EXPIRED')
  return Object.freeze({ ...scope, status: 'DOCKER_JOINT_RUN_GRANT_REVIEW_INPUT' as const,
    payload: Object.freeze({ ...payload, request: Object.freeze(payload.request) }), bytes: canonicalJson(payload) })
}

export type ProtectedDockerJointControllerAuthorityState = Readonly<{
  protocol: 'causetrail.docker-joint.run-authority.v1'; source: 'FIXED_INSTALLED_MAINTENANCE_SCHEDULER';
  taskId: string; runId: string; grantId: string; authorizationId: string; requestDigest: string;
  installationDigest: string; installationRoot: string; runGrantDigest: string; workerDeploymentDigest: string;
  workerDeployment: WindowsLinuxDockerWorkerDeployment; validatorAssetManifest: ValidatorReadOnlyAssetManifest;
  validatorAssetManifestDigest: string; testManifestDigest: string; securityScopeDigest: string; runtimeDigest: string;
  independentReadbackDigest: string; tokenGrantDigest: string; claimDigest: string; expiresAt: string; maximumUses: 1;
  requester: DockerJointControllerRequester;
  sandbox: Readonly<{ backend: 'linux-docker'; imageDigest: string; configurationDigest: string }>;
}>
export type ProtectedDockerJointControllerAuthority = Readonly<{
  kind: 'PROTECTED_DOCKER_JOINT_CONTROLLER_AUTHORITY'; assertCurrent: () => void
}>
export type ProtectedDockerJointControllerAuthorityBinding = Readonly<Pick<ProtectedDockerJointControllerAuthorityState,
  'grantId' | 'taskId' | 'runId' | 'installationDigest' | 'runGrantDigest' | 'requestDigest'>>
const protectedDockerAuthorities = new WeakMap<ProtectedDockerJointControllerAuthority, ProtectedDockerJointControllerAuthorityState>()
const dockerAuthorityBindingSchema = z.object({ grantId: z.string().uuid(), taskId: identifier, runId: identifier,
  installationDigest: digest, runGrantDigest: digest, requestDigest: digest }).strict()
const dockerAuthoritySchema = z.object({ protocol: z.literal('causetrail.docker-joint.run-authority.v1'),
  source: z.literal('FIXED_INSTALLED_MAINTENANCE_SCHEDULER'), taskId: identifier, runId: identifier,
  grantId: z.string().uuid(), authorizationId: z.string(), requestDigest: digest, installationDigest: digest,
  installationRoot: z.string(), runGrantDigest: digest, workerDeploymentDigest: digest,
  workerDeployment: z.object({ distribution: z.string(), nodePath: z.string(), nodeSha256: digest,
    workerPath: z.string(), workerSha256: digest, dockerAccess: z.literal('USER_SOCKET'),
    validatorAssets: z.object({ root: z.string(), manifestDigest: digest,
      files: z.array(z.object({ path: relativeFile, bytes: z.number().int().positive(), sha256: digest }).strict()) }).strict(),
    accessContract: z.object({ protocol: z.literal('causetrail-linux-docker-access-v1'), linuxUser: z.string(),
      uid: z.number().int(), gid: z.number().int(), requiredGroups: z.array(z.number().int()),
      endpoint: z.literal('unix:///var/run/docker.sock'), daemonId: z.string(), daemonVersion: z.string(),
      architecture: z.string(), imageId: z.string(), dockerCliSha256: digest,
      runtimeDependencies: z.array(z.object({ path: z.string(), sha256: digest }).strict()) }).strict() }).strict(),
  validatorAssetManifest: z.object({ protocol: z.literal('causetrail-validator-readonly-assets-v1'),
    installationDigest: digest, directory: z.literal('validator-assets'),
    files: z.array(z.object({ path: relativeFile, bytes: z.number().int().positive(), sha256: digest }).strict()).min(1).max(128) }).strict(),
  validatorAssetManifestDigest: digest, testManifestDigest: digest, requester: dockerRequesterSchema, securityScopeDigest: digest, runtimeDigest: digest,
  independentReadbackDigest: digest, tokenGrantDigest: digest, claimDigest: digest,
  expiresAt: z.string().datetime(), maximumUses: z.literal(1),
  sandbox: z.object({ backend: z.literal('linux-docker'), imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    configurationDigest: digest }).strict(),
}).strict()

function observeProtectedDockerAuthority(expected: ProtectedDockerJointControllerAuthorityBinding): ProtectedDockerJointControllerAuthorityState {
  if (process.platform !== 'win32') throw new Error('CONTROLLER_DOCKER_PROTECTED_WINDOWS_SOURCE_REQUIRED')
  dockerAuthorityBindingSchema.parse(expected)
  const command = "$ErrorActionPreference='Stop';$WarningPreference='Stop';$ProgressPreference='SilentlyContinue';Import-Module -Name '"
    + CONTROLLER_PROTECTED_REUSE_CONSUMER.module + "' -ErrorAction Stop;Get-CauseTrailDockerJointRunAuthority -GrantId '"
    + expected.grantId + "'|ConvertTo-Json -Compress -Depth 32"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  const observed = dockerAuthoritySchema.parse(JSON.parse(raw))
  for (const [key, value] of Object.entries(expected)) {
    if (observed[key as keyof typeof observed] !== value) throw new Error('CONTROLLER_DOCKER_PROTECTED_AUTHORITY_BINDING_REJECTED')
  }
  inspectWindowsLinuxDockerWorkerDeployment(observed.workerDeployment)
  if (sha256Canonical(observed.workerDeployment) !== observed.workerDeploymentDigest
    || sha256Canonical(observed.validatorAssetManifest) !== observed.validatorAssetManifestDigest
    || observed.validatorAssetManifest.installationDigest !== observed.installationDigest
    || observed.workerDeployment.validatorAssets.manifestDigest !== observed.validatorAssetManifestDigest
    || sha256Canonical(observed.workerDeployment.validatorAssets.files) !== sha256Canonical(observed.validatorAssetManifest.files)
    || observed.requester.pid !== process.pid
    || sha256Canonical(observed.requester) !== sha256Canonical(readDockerJointControllerRequesterIdentity())
    || observed.workerDeployment.accessContract.imageId !== observed.sandbox.imageDigest
    || Date.parse(observed.expiresAt) <= Date.now()) throw new Error('CONTROLLER_DOCKER_PROTECTED_AUTHORITY_CONTENT_REJECTED')
  const installation = observeProtectedDockerInstallation(observed.installationDigest)
  if (installation.installationRoot !== observed.installationRoot
    || installation.independentReadbackDigest !== observed.independentReadbackDigest) {
    throw new Error('CONTROLLER_DOCKER_PROTECTED_AUTHORITY_INSTALLATION_REJECTED')
  }
  return freezeDockerAuthority(observed)
}

function freezeDockerAuthority<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeDockerAuthority); Object.freeze(value) }
  return value
}

export function readDockerJointControllerRequesterIdentity(): DockerJointControllerRequester {
  if (process.platform !== 'win32') throw new Error('CONTROLLER_DOCKER_WINDOWS_REQUESTER_REQUIRED')
  const command = "$ErrorActionPreference='Stop';$p=[Diagnostics.Process]::GetProcessById(" + process.pid
    + ");$r=@{pid=$p.Id;startTimeTicks=$p.StartTime.ToUniversalTime().Ticks.ToString();sessionId=$p.SessionId;windowsSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value};"
    + "if(Test-Path -LiteralPath 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1\\single-user-v2-plan.json'){Import-Module -Name '"
    + CONTROLLER_PROTECTED_REUSE_CONSUMER.module
    + "';$i=Get-CauseTrailSingleUserIdentityV2;$r.identityProfile='SINGLE_USER_PROTECTED_AUTHORITY_V2';$r.identityDigest=$i.digest};[Console]::Out.Write(($r|ConvertTo-Json -Compress))"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  const identity = dockerRequesterSchema.parse(JSON.parse(raw))
  if (identity.pid !== process.pid) throw new Error('CONTROLLER_DOCKER_REQUESTER_PROCESS_REJECTED')
  if ('identityProfile' in identity) {
    const profileCommand = "$ErrorActionPreference='Stop';Import-Module -Name '" + CONTROLLER_PROTECTED_REUSE_CONSUMER.module
      + "';Get-CauseTrailSingleUserIdentityV2|ConvertTo-Json -Compress -Depth 8"
    const content = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
      [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(profileCommand, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'],
        env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
    const observed = z.object({ profile: singleUserProfileSchema, digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(JSON.parse(content))
    if (observed.profile.profile !== SINGLE_USER_AUTHORITY_V2 || sha256Canonical(observed.profile) !== observed.digest) {
      throw new Error('V2_PROTECTED_PROFILE_REJECTED')
    }
    inspectSingleUserRequester(identity, observed.profile)
  }
  return Object.freeze(identity)
}

/** No injected key, process runner, proof object or JSON can issue this capability.
 * The fixed installed API must verify protected provenance on every observation. */
export function loadProtectedDockerJointControllerAuthority(expected: ProtectedDockerJointControllerAuthorityBinding): ProtectedDockerJointControllerAuthority {
  const pins = Object.freeze({ ...expected }), observed = observeProtectedDockerAuthority(pins)
  const assertCurrent = () => {
    const current = observeProtectedDockerAuthority(pins)
    if (sha256Canonical(current) !== sha256Canonical(observed)) throw new Error('CONTROLLER_DOCKER_PROTECTED_AUTHORITY_CHANGED')
  }
  const value = Object.freeze({ kind: 'PROTECTED_DOCKER_JOINT_CONTROLLER_AUTHORITY' as const, assertCurrent })
  protectedDockerAuthorities.set(value, observed)
  return value
}
export function assertProtectedDockerJointControllerAuthority(value: ProtectedDockerJointControllerAuthority,
  expected?: Partial<ProtectedDockerJointControllerAuthorityBinding>): void {
  const state = value && protectedDockerAuthorities.get(value)
  if (!state) throw new Error('CONTROLLER_DOCKER_PROTECTED_AUTHORITY_REQUIRED')
  if (expected && Object.entries(expected).some(([key, pin]) => state[key as keyof typeof state] !== pin)) {
    throw new Error('CONTROLLER_DOCKER_PROTECTED_AUTHORITY_BINDING_REJECTED')
  }
  value.assertCurrent()
}
export function readProtectedDockerJointControllerAuthority(value: ProtectedDockerJointControllerAuthority) {
  assertProtectedDockerJointControllerAuthority(value)
  return protectedDockerAuthorities.get(value)!
}

const legacyDockerInstallationAuthoritySchema = z.object({ protocol: z.literal('causetrail.docker-joint.installation-authority.v1'),
  source: z.literal('FIXED_INSTALLED_MAINTENANCE_INDEPENDENT_READBACK'), installationDigest: digest,
  installationRoot: z.string(), independentReadbackDigest: digest, requestDigest: digest, dispatchDigest: digest,
  accessReadbackDigest: digest, readbackSid: z.string().regex(/^S-1-5-21-(\d+-){3}\d+$/), inventory: installationSchema,
}).strict()
const singleUserDockerInstallationAuthoritySchema = legacyDockerInstallationAuthoritySchema.extend({
  protocol: z.literal('causetrail.docker-joint.installation-authority.v2'),
  source: z.literal('FIXED_INSTALLED_PROTECTED_V2_INSPECTOR'), identity: singleUserProfileSchema,
  inspection: singleUserInspectionSchema,
}).strict()
const dockerInstallationAuthoritySchema = z.union([legacyDockerInstallationAuthoritySchema, singleUserDockerInstallationAuthoritySchema])
export type ProtectedDockerJointInstallationAuthorityState = Readonly<Omit<z.infer<typeof dockerInstallationAuthoritySchema>, 'inventory'> & {
  inventory: ControllerInstallation
}>
export type ProtectedDockerJointInstallationAuthority = Readonly<{
  kind: 'PROTECTED_DOCKER_JOINT_INSTALLATION_AUTHORITY'; assertCurrent: () => void
}>
const protectedDockerInstallations = new WeakMap<ProtectedDockerJointInstallationAuthority, ProtectedDockerJointInstallationAuthorityState>()

/** This source check alone is not authority. It can only reject a caller;
 * protected OS provenance still comes from the fixed installed API. */
export function assertDockerJointControllerRuntimeSource(installation: ControllerInstallation): void {
  const inventory = installationSchema.parse(installation)
  const injected = Object.keys(process.env).some(name => ['NODE_OPTIONS', 'NODE_PATH'].includes(name.toUpperCase())
    && process.env[name] !== undefined && process.env[name] !== '')
  if (injected || process.execArgv.length) throw new Error('CONTROLLER_DOCKER_INJECTED_RUNTIME_REJECTED')
  const root = 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-' + inventory.versionId
  const entry = path.win32.join(root, inventory.controllerEntry)
  const moduleUrl = new URL(import.meta.url)
  if (process.platform !== 'win32' || inventory.root !== root || moduleUrl.protocol !== 'file:' || moduleUrl.search || moduleUrl.hash
    || fileURLToPath(moduleUrl).toLowerCase() !== entry.toLowerCase()
    || !process.argv[1] || path.resolve(process.argv[1]).toLowerCase() !== entry.toLowerCase()) {
    throw new Error('CONTROLLER_DOCKER_INSTALLED_CONTROLLER_SOURCE_REQUIRED')
  }
  const nodes = inventory.files.filter(file => path.win32.basename(file.path).toLowerCase() === 'node.exe')
  const controller = inventory.files.find(file => file.path === inventory.controllerEntry)
  if (nodes.length !== 1 || !controller
    || process.execPath.toLowerCase() !== path.win32.join(root, nodes[0]!.path).toLowerCase()) {
    throw new Error('CONTROLLER_DOCKER_INSTALLED_NODE_SOURCE_REQUIRED')
  }
  for (const file of [nodes[0]!, controller]) {
    const filename = path.win32.join(root, file.path)
    let cursor = path.parse(filename).root
    for (const part of path.relative(cursor, filename).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part)
      if (lstatSync(cursor).isSymbolicLink()) throw new Error('CONTROLLER_DOCKER_RUNTIME_LINK_REJECTED')
    }
    const before = lstatSync(filename)
    if (!before.isFile() || before.nlink !== 1 || realpathSync(filename).toLowerCase() !== filename.toLowerCase()
      || before.size !== file.bytes) throw new Error('CONTROLLER_DOCKER_RUNTIME_FILE_REJECTED')
    const bytes = readFileSync(filename), after = lstatSync(filename)
    if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256
      || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) {
      throw new Error('CONTROLLER_DOCKER_RUNTIME_CONTENT_CHANGED')
    }
  }
}

function observeProtectedDockerInstallation(installationDigest: string): ProtectedDockerJointInstallationAuthorityState {
  digest.parse(installationDigest)
  if (process.platform !== 'win32') throw new Error('CONTROLLER_DOCKER_PROTECTED_WINDOWS_SOURCE_REQUIRED')
  const command = "$ErrorActionPreference='Stop';$WarningPreference='Stop';$ProgressPreference='SilentlyContinue';Import-Module -Name '"
    + CONTROLLER_PROTECTED_REUSE_CONSUMER.module + "' -ErrorAction Stop;Get-CauseTrailDockerJointInstallationAuthority -InstallationDigest '"
    + installationDigest + "'|ConvertTo-Json -Compress -Depth 32"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 262144, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  const state = dockerInstallationAuthoritySchema.parse(JSON.parse(raw))
  const names = state.inventory.files.map(file => file.path.toLowerCase())
  if (state.installationDigest !== installationDigest || sha256Canonical(state.inventory) !== installationDigest
    || state.installationRoot !== state.inventory.root
    || state.installationRoot !== 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-' + state.inventory.versionId
    || (state.protocol === 'causetrail.docker-joint.installation-authority.v1'
      && state.readbackSid === 'S-1-5-21-4275230604-61085315-700931950-1001')
    || new Set(names).size !== names.length || !state.inventory.files.some(file => file.path === state.inventory.controllerEntry)) {
    throw new Error('CONTROLLER_DOCKER_PROTECTED_INSTALLATION_CONTENT_REJECTED')
  }
  const requester = readDockerJointControllerRequesterIdentity()
  if (state.protocol === 'causetrail.docker-joint.installation-authority.v2') {
    inspectSingleUserRequester(requester, state.identity)
    if (state.readbackSid !== state.identity.dailySid) throw new Error('V2_READBACK_PROFILE_REJECTED')
    // Pin provenance was checked by the protected installed API; the JSON guard
    // below is an additional binding check and cannot issue a capability itself.
    inspectSingleUserInspectionContent(state.inspection, state.identity,
      { installationDigest, inspectorSha256: state.inspection.inspectorSha256 })
  } else if ('identityProfile' in requester) throw new Error('V2_INSTALLATION_DOWNGRADE_REJECTED')
  assertDockerJointControllerRuntimeSource(state.inventory)
  return freezeDockerAuthority(state)
}

/** Pre-model installation authority is independent of a later candidate-bound
 * Run grant. Only the fixed protected API may create this capability. */
export function loadProtectedDockerJointInstallationAuthority(expected: Readonly<{ installationDigest: string }>): ProtectedDockerJointInstallationAuthority {
  z.object({ installationDigest: digest }).strict().parse(expected)
  const installationDigest = expected.installationDigest, observed = observeProtectedDockerInstallation(installationDigest)
  const assertCurrent = () => {
    if (sha256Canonical(observeProtectedDockerInstallation(installationDigest)) !== sha256Canonical(observed)) {
      throw new Error('CONTROLLER_DOCKER_PROTECTED_INSTALLATION_CHANGED')
    }
  }
  const value = Object.freeze({ kind: 'PROTECTED_DOCKER_JOINT_INSTALLATION_AUTHORITY' as const, assertCurrent })
  protectedDockerInstallations.set(value, observed)
  return value
}
export function assertProtectedDockerJointInstallationAuthority(value: ProtectedDockerJointInstallationAuthority,
  expected?: Readonly<{ installationDigest?: string }>): void {
  const state = value && protectedDockerInstallations.get(value)
  if (!state) throw new Error('CONTROLLER_DOCKER_PROTECTED_INSTALLATION_REQUIRED')
  if (expected?.installationDigest !== undefined && expected.installationDigest !== state.installationDigest) {
    throw new Error('CONTROLLER_DOCKER_PROTECTED_INSTALLATION_BINDING_REJECTED')
  }
  value.assertCurrent()
}
export function readProtectedDockerJointInstallationAuthority(value: ProtectedDockerJointInstallationAuthority) {
  assertProtectedDockerJointInstallationAuthority(value)
  return protectedDockerInstallations.get(value)!
}

const activatedDockerJointGrants = new Set<string>()
const pendingDockerJointSchema = dockerAuthorityBindingSchema.extend({
  protocol: z.literal('causetrail.docker-joint.pending-admission.v1'),
  source: z.literal('FIXED_INSTALLED_SIGNED_ACTIVE_GRANT'), requester: dockerRequesterSchema,
  expiresAt: z.string().datetime(),
}).strict()

/** Activation is not authorization. A later load must observe the installed
 * authority's protected one-use receipt; schtasks exit zero cannot create it. */
export function activateProtectedDockerJointControllerAdmission(options: Readonly<{
  installationAuthority: ProtectedDockerJointInstallationAuthority;
  expected: ProtectedDockerJointControllerAuthorityBinding
}>) {
  const expected = dockerAuthorityBindingSchema.parse(options.expected)
  assertProtectedDockerJointInstallationAuthority(options.installationAuthority, { installationDigest: expected.installationDigest })
  if (activatedDockerJointGrants.has(expected.grantId)) throw new Error('CONTROLLER_DOCKER_ACTIVATION_ALREADY_ATTEMPTED')
  const command = "$ErrorActionPreference='Stop';$WarningPreference='Stop';$ProgressPreference='SilentlyContinue';Import-Module -Name '"
    + CONTROLLER_PROTECTED_REUSE_CONSUMER.module + "' -ErrorAction Stop;Get-CauseTrailDockerJointPendingAdmission -GrantId '"
    + expected.grantId + "'|ConvertTo-Json -Compress -Depth 16"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  const pending = pendingDockerJointSchema.parse(JSON.parse(raw))
  if (Object.entries(expected).some(([key, value]) => pending[key as keyof typeof pending] !== value)
    || pending.requester.pid !== process.pid || Date.parse(pending.expiresAt) <= Date.now()) {
    throw new Error('CONTROLLER_DOCKER_PENDING_ADMISSION_REJECTED')
  }
  assertProtectedDockerJointInstallationAuthority(options.installationAuthority, { installationDigest: expected.installationDigest })
  activatedDockerJointGrants.add(expected.grantId)
  execFileSync('C:\\Windows\\System32\\schtasks.exe', ['/Run', '/TN', '\\CauseTrail\\DockerJointAdmissionV1'],
    { windowsHide: true, timeout: 10000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  return Object.freeze({ status: 'FIXED_TASK_ACTIVATION_REQUESTED' as const, grantId: expected.grantId,
    protectedRunAuthority: 'NOT_YET_OBSERVED' as const })
}

export type ProtectedDockerJointTaskAuthority = Readonly<{ kind: 'PROTECTED_DOCKER_JOINT_TASK_AUTHORITY'; assertCurrent: () => void }>
export type ProtectedDockerJointTaskAuthorityState = DockerJointTaskBundle
const dockerTaskAuthorities = new WeakMap<ProtectedDockerJointTaskAuthority, DockerJointTaskBundle>()
function observeDockerJointTask(installationAuthority: ProtectedDockerJointInstallationAuthority, grantId: string): DockerJointTaskBundle {
  z.string().uuid().parse(grantId)
  const installation = readProtectedDockerJointInstallationAuthority(installationAuthority)
  const command = "$ErrorActionPreference='Stop';$WarningPreference='Stop';Import-Module -Name '" + CONTROLLER_PROTECTED_REUSE_CONSUMER.module
    + "' -ErrorAction Stop;Get-CauseTrailDockerJointTaskAuthority -GrantId '" + grantId + "'|ConvertTo-Json -Compress -Depth 48"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1048576, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  const state = JSON.parse(raw) as DockerJointTaskBundle
  inspectDockerJointDelegatedTaskBundle(state)
  if (state.taskGrant.grantId !== grantId || state.taskGrant.installationDigest !== installation.installationDigest
    || sha256Canonical(state.installation) !== installation.installationDigest) throw new Error('CONTROLLER_DOCKER_TASK_INSTALLATION_REJECTED')
  inspectWindowsLinuxDockerWorkerDeployment(state.workerDeployment)
  return freezeDockerAuthority(state)
}
export function loadProtectedDockerJointTaskAuthority(options: Readonly<{
  installationAuthority: ProtectedDockerJointInstallationAuthority; grantId: string
}>): ProtectedDockerJointTaskAuthority {
  const state = observeDockerJointTask(options.installationAuthority, options.grantId)
  const assertCurrent = () => {
    if (sha256Canonical(observeDockerJointTask(options.installationAuthority, options.grantId)) !== sha256Canonical(state)) {
      throw new Error('CONTROLLER_DOCKER_TASK_AUTHORITY_CHANGED')
    }
  }
  const value = Object.freeze({ kind: 'PROTECTED_DOCKER_JOINT_TASK_AUTHORITY' as const, assertCurrent })
  dockerTaskAuthorities.set(value, state)
  return value
}
export function assertProtectedDockerJointTaskAuthority(value: ProtectedDockerJointTaskAuthority): void {
  if (!value || !dockerTaskAuthorities.has(value)) throw new Error('CONTROLLER_DOCKER_TASK_AUTHORITY_REQUIRED')
  value.assertCurrent()
}
export function readProtectedDockerJointTaskAuthority(value: ProtectedDockerJointTaskAuthority): DockerJointTaskBundle {
  assertProtectedDockerJointTaskAuthority(value)
  return dockerTaskAuthorities.get(value)!
}

function observeDockerJointStart(authority: ProtectedDockerJointTaskAuthority) {
  const state = readProtectedDockerJointTaskAuthority(authority), grantId = state.taskGrant.grantId
  const command = "$ErrorActionPreference='Stop';Import-Module -Name '" + CONTROLLER_PROTECTED_REUSE_CONSUMER.module
    + "';Get-CauseTrailDockerJointTaskStart -GrantId '" + grantId + "'|ConvertTo-Json -Compress -Depth 16"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  return z.discriminatedUnion('status', [z.object({ status: z.literal('PENDING') }).strict(),
    z.object({ status: z.literal('STARTED'), grantId: z.string().uuid(), taskGrantDigest: digest, claimDigest: digest,
      requester: dockerRequesterSchema, taskIdle: z.boolean() }).strict()]).parse(JSON.parse(raw))
}
export function assertProtectedDockerJointTaskModelStart(authority: ProtectedDockerJointTaskAuthority): void {
  const state = readProtectedDockerJointTaskAuthority(authority), observed = observeDockerJointStart(authority)
  if (observed.status !== 'STARTED' || observed.grantId !== state.taskGrant.grantId || observed.taskGrantDigest !== state.taskGrantDigest
    || sha256Canonical(observed.requester) !== sha256Canonical(readDockerJointControllerRequesterIdentity())) {
    throw new Error('CONTROLLER_DOCKER_PROTECTED_TASK_START_REQUIRED')
  }
}

async function writeDelegatedActive(phase: 'START' | 'DERIVE', grantId: string) {
  const root = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\task-requests'
  await regularPath(root, true)
  const filename = path.join(root, 'active.json')
  try { await regularPath(filename, false) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  // This mutable ingress selector is not an approval or a replay ledger.
  await writeFile(filename, canonicalJson({ phase, grantId }))
}
function activateFixedDockerJointTask() {
  execFileSync('C:\\Windows\\System32\\schtasks.exe', ['/Run', '/TN', '\\CauseTrail\\DockerJointAdmissionV1'],
    { windowsHide: true, timeout: 10000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
}
const attemptedTaskStarts = new Set<string>()
export async function claimProtectedDockerJointTaskStart(options: Readonly<{
  taskAuthority: ProtectedDockerJointTaskAuthority; signal?: AbortSignal
}>): Promise<void> {
  const state = readProtectedDockerJointTaskAuthority(options.taskAuthority), grantId = state.taskGrant.grantId
  if (options.signal?.aborted || attemptedTaskStarts.has(grantId)) throw new Error('CONTROLLER_DOCKER_TASK_START_ALREADY_ATTEMPTED')
  attemptedTaskStarts.add(grantId)
  const root = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\task-requests'
  await regularPath(root, true)
  const directory = path.join(root, grantId)
  await mkdir(directory, { recursive: false })
  await regularPath(directory, true)
  await writeFile(path.join(directory, 'start.json'), canonicalJson({ protocol: 'causetrail.docker-joint.task-start.v1',
    grantId, taskGrantDigest: state.taskGrantDigest, requester: readDockerJointControllerRequesterIdentity() }), { flag: 'wx' })
  await writeDelegatedActive('START', grantId)
  activateFixedDockerJointTask()
  const deadline = Math.min(Date.now() + 30000, Date.parse(state.taskGrant.expiresAt))
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new Error('CONTROLLER_DOCKER_TASK_START_CANCELLED')
    const result = observeDockerJointStart(options.taskAuthority)
    if (result.status === 'STARTED' && result.taskIdle) { assertProtectedDockerJointTaskModelStart(options.taskAuthority); return }
    await new Promise<void>(resolve => setTimeout(resolve, 200))
  }
  throw new Error('CONTROLLER_DOCKER_TASK_START_TIMEOUT_CLAIM_NOT_REPLAYABLE')
}

const delegatedPrepared = new WeakMap<CodingV2Admission, Readonly<{ authority: ProtectedDockerJointTaskAuthority; digest: string }>>()
/** The separately approved ingress permits data only. It is never an authority
 * publication; the fixed protected Task verifies and consumes this request. */
export async function prepareDelegatedDockerJointAdmission(options: Readonly<{
  taskAuthority: ProtectedDockerJointTaskAuthority; admission: CodingV2Admission; candidateSource: string; proposal: unknown
}>) {
  const state = readProtectedDockerJointTaskAuthority(options.taskAuthority)
  assertProtectedDockerJointTaskModelStart(options.taskAuthority)
  if (!isCodingV2Admission(options.admission) || delegatedPrepared.has(options.admission)) throw new Error('CONTROLLER_DOCKER_DELEGATION_PREPARATION_REJECTED')
  inspectDockerJointDelegatedAdmission(state, { ...options, admission: options.admission.request })
  const requester = readDockerJointControllerRequesterIdentity()
  const root = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\task-requests'
  await regularPath(root, true)
  const directory = path.join(root, state.taskGrant.grantId)
  await regularPath(directory, true)
  const workspaceStat = await lstat(options.admission.request.scope.workspace.root, { bigint: true })
  if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) throw new Error('CONTROLLER_DOCKER_DELEGATION_WORKSPACE_REJECTED')
  const request = { protocol: 'causetrail.docker-joint.delegated-request.v1', grantId: state.taskGrant.grantId,
    taskGrantDigest: state.taskGrantDigest, requester, admission: options.admission.request,
    candidateSource: options.candidateSource, proposal: options.proposal,
    workspaceObservation: { root: options.admission.request.scope.workspace.root, dev: workspaceStat.dev.toString(),
      ino: workspaceStat.ino.toString(), identity: options.admission.request.scope.workspace.identity } }
  const bytes = canonicalJson(request)
  if (Buffer.byteLength(bytes) > 262144) throw new Error('CONTROLLER_DOCKER_DELEGATION_REQUEST_TOO_LARGE')
  await writeFile(path.join(directory, 'request.json'), bytes, { flag: 'wx' })
  await writeDelegatedActive('DERIVE', state.taskGrant.grantId)
  delegatedPrepared.set(options.admission, Object.freeze({ authority: options.taskAuthority, digest: sha256Canonical(request) }))
  return Object.freeze({ status: 'UNTRUSTED_DELEGATION_REQUEST_PREPARED' as const, requestSha256: sha256Canonical(request),
    evidencePath: path.join(directory, 'request.json'), authorityGranted: false })
}

export async function activateAndLoadDelegatedDockerJointAdmission(options: Readonly<{
  taskAuthority: ProtectedDockerJointTaskAuthority; admission: CodingV2Admission; signal?: AbortSignal
}>): Promise<Readonly<{ authorization: CodingV2SignedAuthorization; authority: ProtectedDockerJointControllerAuthority }>> {
  const prepared = delegatedPrepared.get(options.admission), state = readProtectedDockerJointTaskAuthority(options.taskAuthority)
  assertProtectedDockerJointTaskModelStart(options.taskAuthority)
  if (!prepared || prepared.authority !== options.taskAuthority || options.signal?.aborted) throw new Error('CONTROLLER_DOCKER_DELEGATION_PREPARED_SOURCE_REQUIRED')
  const grantId = state.taskGrant.grantId
  if (activatedDockerJointGrants.has(grantId)) throw new Error('CONTROLLER_DOCKER_ACTIVATION_ALREADY_ATTEMPTED')
  activatedDockerJointGrants.add(grantId)
  activateFixedDockerJointTask()
  const deadline = Math.min(Date.now() + 30000, Date.parse(options.admission.request.expiresAt))
  const receipt = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\run-receipts\\' + grantId + '\\authorization.json'
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new Error('CONTROLLER_DOCKER_DELEGATION_CANCELLED')
    const command = "$ErrorActionPreference='Stop';Import-Module -Name '" + CONTROLLER_PROTECTED_REUSE_CONSUMER.module
      + "';Get-CauseTrailDockerJointDelegatedResult -GrantId '" + grantId + "'|ConvertTo-Json -Compress -Depth 32"
    const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
      [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1048576, stdio: ['ignore', 'pipe', 'pipe'],
        env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
    const result = JSON.parse(raw) as { status: string; requestSha256?: string; authorization?: CodingV2SignedAuthorization }
    if (result.status === 'PENDING') {
      await new Promise<void>(resolve => setTimeout(resolve, 200))
      continue
    }
    if (result.status !== 'ISSUED' || result.requestSha256 !== prepared.digest || !result.authorization) {
      throw new Error('CONTROLLER_DOCKER_DELEGATION_RESULT_REJECTED:' + receipt)
    }
    options.admission.authorize(result.authorization)
    const authority = loadProtectedDockerJointControllerAuthority({ grantId, taskId: state.task.taskId, runId: state.task.runId,
      installationDigest: state.taskGrant.installationDigest, runGrantDigest: state.runGrantDigest, requestDigest: options.admission.request.digest })
    if (readProtectedDockerJointControllerAuthority(authority).authorizationId !== result.authorization.payload.authorizationId) {
      throw new Error('CONTROLLER_DOCKER_DELEGATED_AUTHORIZATION_CHANGED')
    }
    return Object.freeze({ authorization: result.authorization, authority })
  }
  throw new Error('CONTROLLER_DOCKER_DELEGATION_TIMEOUT:' + receipt)
}

export type ProtectedDockerJointAdmissionSelfTestAuthority = Readonly<{
  kind: 'PROTECTED_DOCKER_JOINT_ADMISSION_SELF_TEST_AUTHORITY'; assertCurrent: () => void
}>
const dockerAdmissionSelfTests = new WeakMap<ProtectedDockerJointAdmissionSelfTestAuthority, DockerJointAdmissionSelfTestBundle>()
function observeDockerJointAdmissionSelfTest(installationAuthority: ProtectedDockerJointInstallationAuthority, grantId: string) {
  z.string().uuid().parse(grantId)
  const installation = readProtectedDockerJointInstallationAuthority(installationAuthority)
  const command = "$ErrorActionPreference='Stop';$WarningPreference='Stop';Import-Module -Name '" + CONTROLLER_PROTECTED_REUSE_CONSUMER.module
    + "' -ErrorAction Stop;Get-CauseTrailDockerJointSelfTestAuthority -GrantId '" + grantId + "'|ConvertTo-Json -Compress -Depth 48"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1048576, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  const state = JSON.parse(raw) as DockerJointAdmissionSelfTestBundle
  inspectDockerJointAdmissionSelfTestBundle(state)
  if (state.taskGrant.grantId !== grantId || state.taskGrant.installationDigest !== installation.installationDigest
    || sha256Canonical(state.installation) !== installation.installationDigest
    || state.selfTest.independentReadbackDigest !== installation.independentReadbackDigest) {
    throw new Error('CONTROLLER_ADMISSION_SELF_TEST_INSTALLATION_REJECTED')
  }
  return freezeDockerAuthority(state)
}
export function loadProtectedDockerJointAdmissionSelfTestAuthority(options: Readonly<{
  installationAuthority: ProtectedDockerJointInstallationAuthority; grantId: string
}>): ProtectedDockerJointAdmissionSelfTestAuthority {
  const state = observeDockerJointAdmissionSelfTest(options.installationAuthority, options.grantId)
  const assertCurrent = () => {
    if (sha256Canonical(observeDockerJointAdmissionSelfTest(options.installationAuthority, options.grantId)) !== sha256Canonical(state)) {
      throw new Error('CONTROLLER_ADMISSION_SELF_TEST_AUTHORITY_CHANGED')
    }
  }
  const value = Object.freeze({ kind: 'PROTECTED_DOCKER_JOINT_ADMISSION_SELF_TEST_AUTHORITY' as const, assertCurrent })
  dockerAdmissionSelfTests.set(value, state)
  return value
}
export function assertProtectedDockerJointAdmissionSelfTestAuthority(value: ProtectedDockerJointAdmissionSelfTestAuthority): void {
  if (!value || !dockerAdmissionSelfTests.has(value)) throw new Error('CONTROLLER_ADMISSION_SELF_TEST_AUTHORITY_REQUIRED')
  value.assertCurrent()
}
export function readProtectedDockerJointAdmissionSelfTestAuthority(value: ProtectedDockerJointAdmissionSelfTestAuthority) {
  assertProtectedDockerJointAdmissionSelfTestAuthority(value)
  return dockerAdmissionSelfTests.get(value)!
}

function observeDockerJointAdmissionSelfTestPhase(authority: ProtectedDockerJointAdmissionSelfTestAuthority, phase: 'START' | 'DERIVE', timeoutMs: number) {
  const state = readProtectedDockerJointAdmissionSelfTestAuthority(authority)
  const getter = phase === 'START' ? 'Get-CauseTrailDockerJointSelfTestStart' : 'Get-CauseTrailDockerJointSelfTestResult'
  const command = "$ErrorActionPreference='Stop';$WarningPreference='Stop';Import-Module -Name '" + CONTROLLER_PROTECTED_REUSE_CONSUMER.module
    + "' -ErrorAction Stop;" + getter + " -GrantId '" + state.taskGrant.grantId + "'|ConvertTo-Json -Compress -Depth 32"
  const raw = execFileSync(CONTROLLER_PROTECTED_REUSE_CONSUMER.executable,
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: Math.max(1, Math.min(10000, timeoutMs)), maxBuffer: 1048576,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  return JSON.parse(raw) as unknown
}

/** Data-only verification. Even a valid self-test signature is never a CodingV2
 * authorization, a Run Authority, a Host capability or an acceptance receipt. */
export function inspectDockerJointAdmissionSelfTestResult(bundle: DockerJointAdmissionSelfTestBundle,
  request: ReturnType<typeof createDockerJointAdmissionSelfTestRequest>, raw: unknown) {
  inspectDockerJointAdmissionSelfTestBundle(bundle)
  const result = z.object({ status: z.literal('SELF_TEST_ISSUED'), requestSha256: digest, authorization: z.unknown() }).strict().parse(raw)
  if (result.requestSha256 !== sha256Canonical(request)) throw new Error('CONTROLLER_ADMISSION_SELF_TEST_REQUEST_BINDING_REJECTED')
  verifyDockerJointAdmissionSelfTestAuthorization(bundle, request, result.authorization)
  return Object.freeze({ protocol: 'causetrail.docker-joint.admission-self-test-receipt.v1' as const,
    status: 'ADMISSION_SELF_TEST_VERIFIED' as const, purpose: SELF_TEST_PURPOSE, grantId: bundle.taskGrant.grantId,
    installationDigest: bundle.taskGrant.installationDigest, taskGrantDigest: bundle.taskGrantDigest,
    requestSha256: result.requestSha256, authorizationSha256: sha256Canonical(result.authorization),
    evidencePath: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\run-receipts\\' + bundle.taskGrant.grantId + '\\self-test-result.json',
    authorityGranted: false as const, modelsCalled: 0 as const, dockerCommands: 0 as const, hostToolsExecuted: 0 as const,
    checkpointExecuted: false as const, coordinatorExecuted: false as const, formalAcceptance: 'NOT_VERIFIED' as const })
}

/** The existing fixed Task consumes independent non-paid START/DERIVE claims.
 * No CodingV2Admission object, executable workspace or execution factory exists
 * on this path; its result deliberately has no private authority brand. */
export async function runProtectedDockerJointAdmissionSelfTest(options: Readonly<{
  taskAuthority: ProtectedDockerJointAdmissionSelfTestAuthority; signal?: AbortSignal
}>) {
  const state = readProtectedDockerJointAdmissionSelfTestAuthority(options.taskAuthority), grantId = state.taskGrant.grantId
  let deadline = Date.now() + remainingDockerJointAdmissionSelfTestMs(state)
  const assertTime = () => {
    options.signal?.throwIfAborted()
    if (Date.now() >= deadline) throw new Error('CONTROLLER_ADMISSION_SELF_TEST_TIMEOUT_CLAIM_NOT_REPLAYABLE')
    assertProtectedDockerJointAdmissionSelfTestAuthority(options.taskAuthority)
    options.signal?.throwIfAborted()
    if (Date.now() >= deadline) throw new Error('CONTROLLER_ADMISSION_SELF_TEST_TIMEOUT_CLAIM_NOT_REPLAYABLE')
  }
  assertTime()
  if (attemptedTaskStarts.has(grantId)) throw new Error('CONTROLLER_ADMISSION_SELF_TEST_ALREADY_ATTEMPTED')
  attemptedTaskStarts.add(grantId)
  const root = 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\task-requests'
  await regularPath(root, true)
  const directory = path.join(root, grantId)
  await mkdir(directory, { recursive: false }); await regularPath(directory, true)
  const requester = readDockerJointControllerRequesterIdentity()
  await writeFile(path.join(directory, 'start.json'), canonicalJson({ protocol: 'causetrail.docker-joint.task-start.v1',
    grantId, taskGrantDigest: state.taskGrantDigest, requester }), { flag: 'wx' })
  assertTime(); await writeDelegatedActive('START', grantId); assertTime(); activateFixedDockerJointTask()
  while (true) {
    assertTime()
    const result = z.discriminatedUnion('status', [z.object({ status: z.literal('PENDING') }).strict(),
      z.object({ status: z.literal('STARTED'), grantId: z.string().uuid(), taskGrantDigest: digest, claimDigest: digest,
        requester: dockerRequesterSchema, taskIdle: z.boolean() }).strict()])
      .parse(observeDockerJointAdmissionSelfTestPhase(options.taskAuthority, 'START', deadline - Date.now()))
    assertTime()
    if (result.status === 'STARTED') {
      if (result.grantId !== grantId || result.taskGrantDigest !== state.taskGrantDigest
        || sha256Canonical(result.requester) !== sha256Canonical(requester)) throw new Error('CONTROLLER_ADMISSION_SELF_TEST_START_BINDING_REJECTED')
      if (result.taskIdle) break
    }
    await new Promise<void>(resolve => setTimeout(resolve, 200))
  }
  assertTime()
  deadline = Date.now() + remainingDockerJointAdmissionSelfTestMs(state)
  const request = createDockerJointAdmissionSelfTestRequest(state, requester)
  await writeFile(path.join(directory, 'request.json'), canonicalJson(request), { flag: 'wx' })
  assertTime(); await writeDelegatedActive('DERIVE', grantId); assertTime(); activateFixedDockerJointTask()
  while (true) {
    assertTime()
    const result = observeDockerJointAdmissionSelfTestPhase(options.taskAuthority, 'DERIVE', deadline - Date.now())
    assertTime()
    const pending = z.object({ status: z.literal('PENDING') }).strict().safeParse(result)
    if (!pending.success) return inspectDockerJointAdmissionSelfTestResult(state, request, result)
    await new Promise<void>(resolve => setTimeout(resolve, 200))
  }
}
