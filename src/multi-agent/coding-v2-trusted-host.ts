import { readFileSync, lstatSync, realpathSync } from 'node:fs'
import { randomUUID, type KeyObject } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createCodingV2Admission, codingV2Path, isCodingV2Admission, type CodingV2Admission, type CodingV2Scope, type FormalCodingBinding } from './coding-authorization-v2.js'
import { assertDockerExecutionAuthority, readDockerExecutionAuthority,
  type DockerExecutionAuthority } from './docker-execution-authority.js'
import { createTrustedDockerCandidateExecution, createTrustedDockerCandidateMutation } from './trusted-candidate-execution.js'
import { bindCodingV2EvidenceAuthority, codingSha256, createCodingEvidenceAuthority, currentCodingBinding, isTrustedCodingArtifact } from './coding-execution-evidence.js'
import type { TrialTokenBudget } from './trial-token-budget.js'
import { runBudgetOperation } from './trial-run-lifecycle.js'
import { createCodingWorkspaceTools, type CodingWorkspaceToolsOptions } from './coding-workspace-tools.js'
import { assertCodingReparseBoundary, pinCodingFiles, withPinnedCodingFiles } from './pinned-coding-files.js'
import type { ToolDefinition } from '../tool.js'

export type OfflineCodingV2HostOptions = Readonly<{
  taskId: string; runId: string; planDigest: string; planRevision: number
  workspaceRoot: string; reviewerKeyId: string; reviewerPublicKey: KeyObject
  files: CodingV2Scope['files']; budget: CodingV2Scope['budget']
  command: CodingWorkspaceToolsOptions['command']; nodeOptions?: string
  clock?: () => Date
  windowsIntegrationTestRoot?: 'C:\\MiniCodeCodingV2Acceptance'
  candidateExecution?: CodingWorkspaceToolsOptions['candidateExecution']
  dockerMutation?: CodingWorkspaceToolsOptions['dockerMutation']
  formal?: FormalCodingBinding
  runBudget?: TrialTokenBudget
  cancelExecution?: () => Promise<void>
}>

const dockerHosts = new WeakSet<object>()
export function codingToolOperationTimeoutMs(tool: string,
  options: Pick<OfflineCodingV2HostOptions, 'budget' | 'command' | 'runBudget'>, dockerJoint: boolean): number {
  // A Docker operation also owns provisioning, the control handshake and receipt readback.
  const operationLimit = tool === 'run_command' && !dockerJoint
    ? options.command.timeoutMs : options.budget.maxDurationMs
  return Math.min(options.runBudget?.grant.limits.maxToolExecutionDurationMs ?? options.budget.maxDurationMs, operationLimit)
}

export type DockerJointCodingV2Host = Awaited<ReturnType<typeof createDockerJointCodingV2Host>>
export function assertDockerJointCodingV2Host(value: unknown): asserts value is DockerJointCodingV2Host {
  if (!value || typeof value !== 'object' || !dockerHosts.has(value)) throw new Error('CODING_DOCKER_INSTALLED_HOST_REQUIRED')
}

/** Control-plane factory, not an Executor tool. Existing temp files and TEST_ONLY only.
 * The caller owns the public trust root, pinned runner and offline preload configuration.
 * Host capabilities/private state must not be given to the data-only Executor. */
export async function createOfflineCodingV2Host(options: OfflineCodingV2HostOptions) {
  if (options.formal?.executionMode === 'DOCKER_JOINT_E2E_V1') throw new Error('CODING_DOCKER_INSTALLED_HOST_REQUIRED')
  return createCodingV2Host(options)
}

/** The installed authority, rather than an injected signing key, authorizes this
 * branch. The in-process Admission remains the tool/budget counter. */
export async function createDockerJointCodingV2Host(options: Omit<OfflineCodingV2HostOptions, 'formal' | 'candidateExecution' | 'dockerMutation'> & Readonly<{
  admission: CodingV2Admission; protectedAuthority: DockerExecutionAuthority
}>) {
  const { admission, protectedAuthority } = options
  if (!isCodingV2Admission(admission) || admission.request.purpose !== 'DOCKER_JOINT_E2E_V1'
    || admission.request.formal?.executionMode !== 'DOCKER_JOINT_E2E_V1' || !admission.request.formal.docker) {
    throw new Error('CODING_DOCKER_ADMISSION_REQUIRED')
  }
  const pins = admission.request.formal.docker
  assertDockerExecutionAuthority(protectedAuthority, { taskId: options.taskId, runId: options.runId,
    installationDigest: pins.installationDigest, runGrantDigest: pins.runGrantDigest, requestDigest: admission.request.digest })
  const state = readDockerExecutionAuthority(protectedAuthority)
  if (admission.readState().authorizationId !== state.authorizationId) throw new Error('CODING_DOCKER_CLAIM_AUTHORIZATION_REJECTED')
  const execution = { mode: 'FORMAL' as const, admission, authority: protectedAuthority,
    deployment: state.workerDeployment, imageId: pins.imageId, containerProgram: '/usr/local/bin/node',
    installationDigest: pins.installationDigest, runGrantDigest: pins.runGrantDigest, testManifestDigest: pins.testManifestDigest }
  const writes = admission.request.scope.files.filter(file => file.access === 'WRITE')
  const approved = options.command.requiredFileSha256 ?? []
  const postWritePins = new Map(approved.map(file => [file.path, file.sha256]))
  if (approved.length !== writes.length || postWritePins.size !== writes.length
    || writes.some(file => !/^[a-f0-9]{64}$/.test(postWritePins.get(file.path) ?? ''))) {
    throw new Error('CODING_DOCKER_WRITE_FILE_PINS_REJECTED')
  }
  const adapter = createTrustedDockerCandidateExecution({ ...execution,
    files: admission.request.scope.files.map(file => ({ path: file.path,
      sha256: file.access === 'WRITE' ? postWritePins.get(file.path)! : file.sha256 })),
    candidateSha256: admission.request.formal.candidateSha256 })
  const host = await createCodingV2Host({ ...options, formal: admission.request.formal,
    candidateExecution: { mode: 'DOCKER_JOINT_E2E_V1', adapter },
    dockerMutation: createTrustedDockerCandidateMutation(execution) }, admission, protectedAuthority)
  const result = Object.freeze({ ...host, protectedAuthority, admission,
    reviewerKeyId: options.reviewerKeyId, reviewerPublicKey: options.reviewerPublicKey,
    candidateExecution: Object.freeze({ mode: 'DOCKER_JOINT_E2E_V1' as const, adapter }) })
  dockerHosts.add(result)
  return result
}

async function createCodingV2Host(options: OfflineCodingV2HostOptions, preparedAdmission?: CodingV2Admission,
  protectedAuthority?: DockerExecutionAuthority) {
  const lifetime = new AbortController(), activeBodies = new Set<Promise<unknown>>()
  const root = path.resolve(options.workspaceRoot), temp = realpathSync.native(os.tmpdir())
  const fixedWindowsTestRoot = process.platform === 'win32' && options.windowsIntegrationTestRoot === 'C:\\MiniCodeCodingV2Acceptance'
    && root === options.windowsIntegrationTestRoot
  if (realpathSync(root) !== root || (!root.startsWith(temp + path.sep) && !fixedWindowsTestRoot
      && !(protectedAuthority?.kind === 'CURRENT_USER_EXECUTION_AUTHORITY'
        && root === path.join(process.env.LOCALAPPDATA!, 'CauseTrail', 'runs', options.runId, 'workspace'))) || lstatSync(root).isSymbolicLink()) {
    throw new Error('CODING_V2_ISOLATED_WORKSPACE_REQUIRED')
  }
  if (!options.nodeOptions || !/^--import=file:\/\/\S+$/.test(options.nodeOptions)) throw new Error('CODING_V2_OFFLINE_PRELOAD_REQUIRED')
  const nodeOptions = options.nodeOptions
  const preloadPath = fileURLToPath(new URL(nodeOptions.slice('--import='.length)))
  const preloadSha256 = codingSha256(readFileSync(preloadPath))
  const stat = lstatSync(root, { bigint: true }), authority = createCodingEvidenceAuthority()
  const runner = options.files.find(file => file.path === options.command.args[0] && file.access === 'READ')
  if (!runner) throw new Error('CODING_V2_PINNED_RUNNER_REQUIRED')
  const programSha256 = codingSha256(readFileSync(process.execPath))
  const hostScope: CodingV2Scope = { taskId: options.taskId, runId: options.runId,
    planDigest: options.planDigest, planRevision: options.planRevision,
    workspace: { root, identity: sha256Canonical({ root, dev: stat.dev.toString(), ino: stat.ino.toString(), host: randomUUID() }) },
    files: options.files, tools: ['read_file', 'write_file', 'run_command'],
    command: { program: options.command.command, programSha256, nodeOptionsSha256: codingSha256(nodeOptions), preloadSha256,
      args: [options.command.args[0]] as [string], cwd: '.' as const,
      runnerSha256: runner.sha256, transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS' as const,
      timeoutMs: options.command.timeoutMs, maxOutputBytes: options.command.maxOutputBytes }, budget: options.budget,
  }
  const admission = preparedAdmission ?? createCodingV2Admission(hostScope, options.reviewerKeyId, options.reviewerPublicKey, options.clock, options.formal)
  if (preparedAdmission) {
    const { workspace: approvedWorkspace, ...approved } = admission.request.scope
    const { workspace: currentWorkspace, ...current } = hostScope
    if (!protectedAuthority || approvedWorkspace.root !== currentWorkspace.root
      || sha256Canonical(approved) !== sha256Canonical(current)) throw new Error('CODING_DOCKER_HOST_SCOPE_REJECTED')
    admission.assertCurrent(); protectedAuthority.assertCurrent()
  }
  bindCodingV2EvidenceAuthority(authority, admission)
  const tools = await createCodingWorkspaceTools({ workspaceRoot: root, authority, admission,
    executionAuthority: protectedAuthority,
    candidateExecution: options.candidateExecution,
    dockerMutation: options.dockerMutation,
    windowsIntegrationTestRoot: options.windowsIntegrationTestRoot,
    writableFiles: options.files.filter(file => file.access === 'WRITE').map(file => file.path),
    observedFiles: options.files.map(file => file.path), command: options.command, nodeOptions: options.nodeOptions })
  let readPins: ReturnType<typeof pinCodingFiles>
  try { readPins = pinCodingFiles(root, options.files.map(file => ({ ...file, access: 'READ' as const })), options.budget.maxFileBytes) }
  catch (error) { tools.close(); throw error }
  const read: ToolDefinition<unknown> = { name: 'read_file', description: 'Read one V2-approved pinned UTF-8 file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    schema: z.object({ path: codingV2Path }).strict(),
    run: input => admission.execute(currentCodingBinding(), 'read_file', input, async () => {
      const parsed = z.object({ path: codingV2Path }).strict().parse(input)
      assertCodingReparseBoundary(root, options.files.map(file => file.path))
      admission.assertCurrent()
      return withPinnedCodingFiles(readPins, async () => ({ ok: true, output: readPins.read(path.join(root, parsed.path)) }))
    }) }
  const definitions = [...tools.definitions, read].map(tool => ({ ...tool, run: async (...args: Parameters<typeof tool.run>) => {
    protectedAuthority?.assertCurrent()
    const current = lstatSync(root, { bigint: true })
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.isSymbolicLink() || realpathSync(root) !== root) {
      admission.invalidate(); throw new Error('CODING_V2_WORKSPACE_IDENTITY_CHANGED')
    }
    if (codingSha256(readFileSync(process.execPath)) !== programSha256 || codingSha256(readFileSync(preloadPath)) !== preloadSha256) {
      admission.invalidate(); throw new Error('CODING_V2_PROGRAM_IDENTITY_CHANGED')
    }
    const operationLimit = codingToolOperationTimeoutMs(tool.name, options, options.formal?.executionMode === 'DOCKER_JOINT_E2E_V1')
    const leaseRemaining = Date.parse(admission.request.expiresAt) - (options.clock?.().getTime() ?? Date.now())
    return runBudgetOperation(options.runBudget, { kind: 'TOOL', name: tool.name, attemptId: currentCodingBinding()?.attemptId ?? options.runId + '-UNBOUND',
      timeoutMs: Math.min(operationLimit, Math.max(0, leaseRemaining)),
      execute: async signal => {
        admission.assertCurrent()
        const commandSignal = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
        commandSignal.throwIfAborted()
        const body = Promise.resolve(tool.run(args[0], { ...args[1],
          command_options: { backend: options.formal?.executionMode === 'DOCKER_JOINT_E2E_V1' ? 'docker' : 'host',
            timeoutMs: options.command.timeoutMs, maxOutputBytes: options.command.maxOutputBytes, environment: {},
            ...args[1].command_options, signal: commandSignal } }))
        activeBodies.add(body)
        try { return await body } finally { activeBodies.delete(body) }
      }, cancel: options.cancelExecution,
      classify: result => {
        const evidence = result.codingEvidence?.filter(item => isTrustedCodingArtifact(item, authority)) ?? []
        const command = evidence.find(item => item.kind === 'TEST_COMMAND')
        return { ok: result.ok && (tool.name === 'read_file' || evidence.length > 0),
          exitCode: command?.kind === 'TEST_COMMAND' ? command.exitCode : null,
          timedOut: command?.kind === 'TEST_COMMAND' ? command.timedOut : false,
          code: command?.kind !== 'TEST_COMMAND' ? undefined : command.diagnostic && /^[A-Z][A-Z0-9_:.-]{1,220}$/.test(command.diagnostic) ? command.diagnostic
            : command.timedOut ? 'TRIAL_TOOL_TIMEOUT' : command.executionOutcome === 'UNKNOWN' ? 'TRIAL_TOOL_RESULT_UNKNOWN'
              : command.exitCode !== 0 ? 'TRIAL_TOOL_EXIT_CODE_' + command.exitCode : undefined,
          authorization: admission.readState().authorizationId ? 'AUTHORIZED' : 'REJECTED',
          result: { evidenceIds: evidence.map(item => item.evidenceId),
            ...(command?.kind === 'TEST_COMMAND' ? { timedOut: command.timedOut, executionOutcome: command.executionOutcome } : {}) } }
      } })
  } }))
  const close = () => { lifetime.abort(new Error('CODING_HOST_CLOSED')); tools.close(); readPins.close() }
  let closing: Promise<void> | undefined
  const closeAsync = () => closing ??= (async () => {
    lifetime.abort(new Error('CODING_HOST_CLOSED'))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const results = await Promise.race([Promise.allSettled([...activeBodies]), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('CODING_DOCKER_TOOL_CLEANUP_UNCONFIRMED')), 10000)
      })])
      const errors = results.filter((item): item is PromiseRejectedResult => item.status === 'rejected').map(item => item.reason)
      if (errors.length) throw new AggregateError(errors, 'CODING_DOCKER_TOOL_SETTLEMENT_FAILED')
    } finally { clearTimeout(timer); close() }
  })()
  return Object.freeze({ request: admission.request, authorize: admission.authorize, readState: admission.readState,
    authority, definitions: Object.freeze(definitions), abort: () => lifetime.abort(new Error('CODING_HOST_CANCELLED')),
    closeAsync, close })
}
