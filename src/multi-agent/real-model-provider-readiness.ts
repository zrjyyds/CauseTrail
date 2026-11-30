import { lstat, readFile, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { candidateContentSha, inspectTrialConfiguration, trialWriteSteps, TRIAL_LIMITS, TRIAL_MODELS, type TrialTask } from './real-model-coding-trial-v1.js'
import { assertLiveTrialConsent } from './trial-live-consent.js'

const roles = ['SUPERVISOR', 'EXECUTOR'] as const
export const TRIAL_LIVE_ENTRY_ENABLED = false
export const TRIAL_PROVIDER_TEMPLATE = Object.freeze(Object.fromEntries(roles.map(role => [role, Object.freeze({
  providerId: `trial-${role.toLowerCase()}`, modelId: TRIAL_MODELS[role],
  modelEnvironment: `MINICODE_${role}_MODEL`,
  baseUrlEnvironment: `MINICODE_${role}_BASE_URL`,
  protocolEnvironment: `MINICODE_${role}_PROTOCOL`,
  supportedProtocol: 'openai-responses',
  protocolStatus: 'REQUIRES_PROVIDER_CAPABILITY_CONFIRMATION',
  allowedEndpointEnvironment: `MINICODE_${role}_ALLOWED_ENDPOINT`,
  capabilityEvidenceEnvironment: `MINICODE_${role}_CAPABILITY_EVIDENCE`,
  credentialReference: `env:MINICODE_${role}_API_KEY`,
  credentialValue: 'NEVER_INCLUDE_IN_THIS_FILE',
  responseTimeoutMs: TRIAL_LIMITS.timeoutMs, connectionTimeoutMs: TRIAL_LIMITS.timeoutMs,
  connectionTimeoutKind: 'COVERED_BY_TOTAL_DEADLINE_NOT_SEPARATELY_TUNED',
  maxRequests: 1, maxOutputTokens: TRIAL_LIMITS.maxOutputTokens, maxInputMessageBytes: TRIAL_LIMITS.maxInputBytes,
  maxWireBytes: 32000, exactInputTokens: 'UNVERIFIED_NO_MODEL_MATCHED_TOKENIZER',
})])))

export function inspectProviderReadiness(environment: NodeJS.ProcessEnv = process.env) {
  const inspected = inspectTrialConfiguration(environment)
  const blockers = [...inspected.errors]
  const providers = roles.map(role => {
    const prefix = `MINICODE_${role}`
    const endpoint = inspected.configuration[role]
    const protocol = environment[`${prefix}_PROTOCOL`]
    const expectedProtocol = 'openai-responses'
    if (protocol !== expectedProtocol) blockers.push(`${role}_PROTOCOL_MISSING_OR_UNSUPPORTED`)
    let endpointValid = false
    try {
      const base = new URL(endpoint.baseUrl)
      const suffix = '/responses'
      const expectedPath = '/v1'
      const exact = endpoint.baseUrl.replace(/\/$/, '') + suffix
      const allowed = environment[`${prefix}_ALLOWED_ENDPOINT`]
      endpointValid = base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash
        && base.pathname.replace(/\/$/, '') === expectedPath && allowed === exact
        && !base.hostname.endsWith('.invalid') && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    } catch { endpointValid = false }
    if (!endpointValid) blockers.push(`${role}_EXACT_HTTPS_ALLOWLIST_REQUIRED`)
    const evidencePresent = Boolean(environment[`${prefix}_CAPABILITY_EVIDENCE`]?.trim())
    if (!evidencePresent) blockers.push(`${role}_PROVIDER_CAPABILITY_EVIDENCE_REQUIRED`)
    return Object.freeze({ role, providerId: `trial-${role.toLowerCase()}`, modelId: TRIAL_MODELS[role],
      protocolConfigured: protocol === expectedProtocol, endpointStatus: endpointValid ? 'STRUCTURE_ONLY_NOT_CONTACTED' : 'MISSING_OR_REJECTED',
      capabilityEvidencePresent: evidencePresent, capabilityVerified: false,
      credentialReference: endpoint.credentialRef, credentialNamePresent: Object.hasOwn(environment, `${prefix}_API_KEY`),
      credentialValueValidated: false })
  })
  blockers.push('PROVIDER_MODEL_CAPABILITY_NOT_INDEPENDENTLY_VERIFIED', 'EXACT_INPUT_TOKEN_BOUND_UNVERIFIED',
    'LIVE_ENTRY_DISABLED_PENDING_EXPLICIT_USER_AUTHORIZATION')
  return Object.freeze({ ready: false as const, status: 'BLOCKED' as const, providers: Object.freeze(providers),
    blockers: Object.freeze([...new Set(blockers)]), limits: TRIAL_LIMITS,
    inputBound: 'UTF8_MESSAGE_BYTES_AND_WIRE_BYTES_ONLY_NOT_EXACT_TOKENS',
    outputBound: 'REQUEST_PARAMETER_AND_POST_RESPONSE_USAGE_CHECK',
    priceCap: 'UNVERIFIED_NO_MONETARY_GUARANTEE', retries: 0, automaticRepairs: 0, totalRealApiRequests: 0 })
}

export async function inspectFrozenTrial(root: string) {
  if (!path.isAbsolute(root)) throw new Error('ABSOLUTE_TRIAL_ROOT_REQUIRED')
  const canonicalRoot = await realpath(root)
  const load = async (file: string) => JSON.parse(await readFile(path.join(canonicalRoot, file), 'utf8'))
  const task = await load('task.json') as TrialTask
  const freeze = await load('freeze.json') as { taskDigest: string; sourceSha256: string; runnerSha256: string }
  if (freeze.taskDigest !== sha256Canonical(task)) throw new Error('FROZEN_TASK_CHANGED')
  const projectFiles = task.manifest === undefined ? [] : trialWriteSteps(task)
  if (task.manifest !== undefined && (freeze.sourceSha256 !== candidateContentSha('', task.initialFiles)
    || !projectFiles.some(file => path.join(path.dirname(task.runnerPath), file.path) === task.sourcePath && file.initial === task.initialSource))) {
    throw new Error('FROZEN_PROJECT_BINDING_CHANGED')
  }
  const files = [...(task.manifest === undefined ? [[task.sourcePath, freeze.sourceSha256]] : projectFiles.map(file =>
    [path.join(path.dirname(task.runnerPath), file.path), createHash('sha256').update(file.initial).digest('hex')])),
    [task.runnerPath, freeze.runnerSha256]]
  for (const [file, expected] of files) {
    const relative = path.relative(canonicalRoot, file)
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('FROZEN_FILE_OUTSIDE_TRIAL')
    let ancestor = file
    while (ancestor !== canonicalRoot) {
      if ((await lstat(ancestor)).isSymbolicLink()) throw new Error('FROZEN_FILE_LINK_REJECTED')
      const parent = path.dirname(ancestor)
      if (parent === ancestor) throw new Error('FROZEN_FILE_OUTSIDE_TRIAL')
      ancestor = parent
    }
    if (!(await lstat(file)).isFile() || (await realpath(file)) !== file
      || createHash('sha256').update(await readFile(file)).digest('hex') !== expected) throw new Error('FROZEN_FILE_CHANGED')
  }
  if (task.runnerSha256 !== freeze.runnerSha256) throw new Error('FROZEN_RUNNER_BINDING_CHANGED')
  return Object.freeze({ taskDigest: freeze.taskDigest, filesVerified: files.length, sourceReferenceAnswerProvided: false,
    completionAdapter: 'createControlledCodingV2Completion', completionStatus: 'REQUIRED_AT_APPLICATION_BINDING_NOT_EXECUTED_BY_PREFLIGHT' })
}

export function assertTrialLiveLaunch(readiness: ReturnType<typeof inspectProviderReadiness>, explicitAuthorization: unknown): void {
  if (!explicitAuthorization) throw new Error('EXPLICIT_LIVE_AUTHORIZATION_REQUIRED')
  assertLiveTrialConsent(explicitAuthorization)
  if (readiness.providers.some(provider => !provider.protocolConfigured
    || provider.endpointStatus !== 'STRUCTURE_ONLY_NOT_CONTACTED' || !provider.credentialNamePresent)) {
    throw new Error('LIVE_PROVIDER_READINESS_BLOCKED')
  }
}
