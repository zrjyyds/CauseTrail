import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { INTEGRATION_SCHEMA_VERSION, type ArtifactRef } from '../integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits } from '../integration/supervisor-contract-v1/semantics.js'
import {
  BudgetExceeded,
  CheckpointRuntime,
  DeterministicEvidenceValidator,
  ExecutionDomainRegistry,
  ExplicitModelRouter,
  FileResourceScope,
  PermissionDenied,
  ProviderRegistry,
  RecoveryRuntime,
  RuntimeContextFactory,
  TraceCollector,
  createArtifactLineageRecord,
  createBudgetGrant,
  createBudgetUsage,
  createCheckpointContract,
  createCheckpointDecision,
  createEvidenceRef,
  createFailureRecord,
  createHandoffContract,
  createOpenAICompatibleProvider,
  createPermissionContext,
  createScopedModelSession,
  createSnapshotAfterApprovedCheckpoint,
  createValidationRequest,
  evidenceContentIdentity,
  parseArtifactLineageRecord,
  parseStableSnapshot,
  type ExplicitModelRoute,
  type FailureClass,
  type OpenAICompatibleProviderOptions,
  type ProviderConfiguration,
  type SnapshotContract,
} from '../runtime/index.js'
import { ToolRegistry, type ToolDefinition } from '../tool.js'
import { readFileTool } from '../tools/read-file.js'

export type SupervisorExecutorProbeOptions = Readonly<{
  configuration: ProviderConfiguration
  route: ExplicitModelRoute
  outputDirectory: string
  mode: 'offline' | 'live'
  providerOptions?: OpenAICompatibleProviderOptions
  /** May tighten the fixed two-request ceiling for negative tests. */
  maxProviderAttempts?: 1 | 2
}>

function hash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

function requestContainsReadResult(body: unknown, expected: string): boolean {
  if (typeof body !== 'string') return false
  const request = JSON.parse(body) as {
    messages?: Array<{
      role?: string
      content?: unknown
      tool_call_id?: string
      tool_calls?: Array<{ id?: string; function?: { name?: string } }>
    }>
  }
  const messages = request.messages ?? []
  return messages.some(message => message.role === 'tool'
    && typeof message.content === 'string' && message.content.endsWith('\n' + expected)
    && message.tool_call_id !== undefined && messages.some(source => source.role === 'assistant'
      && source.tool_calls?.some(call => call.id === message.tool_call_id && call.function?.name === 'read_file')))
}

async function saveJson(directory: string, name: string, value: unknown): Promise<string> {
  const content = JSON.stringify(value, null, 2) + '\n'
  await writeFile(path.join(directory, name), content, { encoding: 'utf8', flag: 'wx' })
  const saved = await readFile(path.join(directory, name))
  if (hash(saved) !== hash(content)) throw new Error('Probe artifact persistence mismatch')
  return 'sha256:' + hash(saved)
}

/** One managed read-only experiment. Supervisor and Validator are deterministic authorities. */
export async function runSupervisorExecutorProbe(options: SupervisorExecutorProbeOptions) {
  const outputDirectory = path.resolve(options.outputDirectory)
  // A fresh directory prevents accidental replacement of previous experiment evidence.
  await mkdir(outputDirectory, { recursive: true })
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'minicode-supervisor-e2e-'))
  const probe = 'MINICODE_' + randomUUID().replaceAll('-', '')
  const fixtureName = 'assigned.txt'
  const fixturePath = path.join(workspace, fixtureName)
  const id = randomUUID()
  const now = () => new Date().toISOString()
  const supervisor = new RuntimeContextFactory({ namespace: 'supervisor-e2e' }).create({
    task_id: 'task-' + id, run_id: 'run-' + id, session_id: 'session-' + id,
    agent_id: 'supervisor-' + id, agent_role: 'supervisor',
  })
  const trace = new TraceCollector(supervisor.run)
  const providers = new ProviderRegistry()
  let httpRequests = 0
  const httpStatuses: number[] = []
  let toolExecutions = 0
  let resultConsumed = false
  const limits = {
    max_turns: 1, max_tool_calls: 1, max_input_tokens: 16384,
    max_output_tokens: 1024, max_provider_attempts: options.maxProviderAttempts ?? 2,
    max_agent_attempts: 1, max_revisions: 0,
  }
  try {
    await writeFile(fixturePath, probe, { encoding: 'utf8', flag: 'wx' })
    const provider = createOpenAICompatibleProvider({
      ...options.configuration,
      options: {
        ...options.configuration.options,
        max_retries: 0, stream: false,
        max_output_tokens: Math.min(options.configuration.options?.max_output_tokens ?? 512, 512),
        request_timeout_ms: Math.min(options.configuration.options?.request_timeout_ms ?? 30000, 30000),
      },
    }, {
      ...options.providerOptions,
      fetchImpl: async (input, init) => {
        if (httpRequests >= limits.max_provider_attempts) throw new Error('Probe HTTP ceiling reached')
        httpRequests += 1
        const response = await (options.providerOptions?.fetchImpl ?? fetch)(input, init)
        httpStatuses.push(response.status)
        resultConsumed ||= response.ok && requestContainsReadResult(init?.body, probe)
        return response
      },
    })
    providers.registerProvider(provider)
    const router = new ExplicitModelRouter(providers)
    const selected = router.select(options.route)
    const parent = createBudgetGrant({
      schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: 'parent-' + id, root_grant_id: 'root-' + id,
      allocation_sequence: 0, revision_no: 0,
      task_id: supervisor.run.task_id, run_id: supervisor.run.run_id,
      scope: 'INITIAL_EXECUTION', issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
      issued_at: now(), allocated_before: createBudgetUsage(), root_limits: limits,
      limits: Object.fromEntries(Object.keys(limits).map(key => [key, 0])),
    })
    const child = createBudgetGrant({
      ...parent, grant_id: 'child-' + id, allocation_sequence: 1, revision_no: 1,
      scope: 'REVISION_EXECUTION', parent_grant_id: parent.grant_id,
      parent_usage_ack_id: 'ack-' + id, allocated_before: budgetAllocationForLimits(parent), limits,
    })
    const checkpointId = 'checkpoint-' + id
    const criterionId = 'exact-content-and-tool-lineage'
    const handoff = createHandoffContract({
      schema_version: 'minicode-execution-domain/v1',
      handoff_id: 'handoff-' + id, assignment_id: 'assignment-' + id, handoff_revision: 0,
      task_id: supervisor.run.task_id, parent_task_id: supervisor.run.task_id,
      source_agent_id: supervisor.identity.agent_id, target_role: 'executor',
      objective: 'Read assigned.txt once and return its complete content.',
      constraints: ['Use only read_file and the exact assigned file.'],
      inputs: [{ name: 'fixture', value: fixtureName }], artifact_refs: [],
      allowed_tools: ['read_file'], resource_scope_ref: 'resource-' + id,
      budget_ref: child.grant_id, budget_limit: limits,
      expected_outputs: ['Exact assigned file content.'],
      acceptance_criteria: [{ id: criterionId, description: 'One authorized read is consumed and the answer equals the assigned content.' }],
      mandatory_checkpoints: [checkpointId], context_refs: [], dependency_refs: [],
    })
    const parentScope = await FileResourceScope.create({
      context: supervisor, policy_version: 'supervisor-e2e-v1', resolution_base: workspace,
      allowed_roots: [], allowed_files: [fixturePath],
    })
    const domains = new ExecutionDomainRegistry()
    const { domain } = await domains.admit({
      handoff, supervisor_context: supervisor,
      parent_permission: createPermissionContext({
        agent_id: supervisor.identity.agent_id, agent_role: 'supervisor',
        allowed_tools: ['read_file'], policy_version: 'supervisor-e2e-v1',
      }),
      parent_resource_scope: parentScope,
      resource_scope: { ref: handoff.resource_scope_ref, allowed_roots: [], allowed_files: [fixturePath] },
      parent_budget_grant: parent, child_budget_grant: child, trace,
      base_tools: new ToolRegistry([{
        ...readFileTool,
        async run(input, context) {
          toolExecutions += 1
          return readFileTool.run(input as Parameters<typeof readFileTool.run>[0], context)
        },
      } as ToolDefinition<unknown>]),
    })
    const binding = {
      execution_domain_id: domain.record.execution_domain_id,
      handoff_id: handoff.handoff_id, handoff_revision: handoff.handoff_revision,
      handoff_contract_digest: handoff.contract_digest,
    }
    const checkpoint = new CheckpointRuntime({
      execution_domain: domain, control_authority_id: supervisor.identity.agent_id,
      current_handoff: () => {
        const current = domains.getCurrent(handoff.assignment_id, handoff.task_id)!
        return { ...current, handoff_revision: current.revision }
      },
      contract: createCheckpointContract({
        ...binding, checkpoint_id: checkpointId, checkpoint_type: 'MANDATORY',
        trigger: { code: 'EXECUTOR_RESULT_READY' },
        required_evidence: [{ criterion_id: criterionId, evidence_type: 'TEST_RESULT' }],
        acceptance_criteria_ref: [criterionId],
        created_by: supervisor.identity.agent_id, logical_sequence: 0,
      }),
    })
    const recovery = new RecoveryRuntime({
      ...binding, trace, actor: supervisor.identity,
      execution_attempt_id: domain.record.execution_attempt_id,
    })
    await saveJson(outputDirectory, 'handoff.json', handoff)
    let snapshot: SnapshotContract | undefined
    let phase: FailureClass = 'EXECUTOR_FAILURE'
    let failureClass: FailureClass | undefined
    let validationStatus: string | undefined
    let candidateRef: ArtifactRef | undefined
    try {
      await domain.start()
      phase = 'MODEL_FAILURE'
      const session = createScopedModelSession(domain.tools, tools => router.createModelAdapter(
        options.route, domain.runtime.invocationIdentity, tools,
      ))
      const messages = await domain.runtime.runTurn({
        ...session, cwd: workspace, maxSteps: 2,
        messages: [{ role: 'user', content: handoff.objective + ' First call read_file with path assigned.txt. Then answer <final>FILE_CONTENT</final> using only the actual file content, without explanation.' }],
      }, { operation_id: 'turn-' + id })
      phase = 'ARTIFACT_FAILURE'
      const final = messages.at(-1)
      const answer = final?.role === 'assistant' ? final.content : ''
      const candidate = {
        answer_sha256: hash(answer), answer_bytes: Buffer.byteLength(answer),
        tool_executions: toolExecutions, tool_result_consumed: resultConsumed,
      }
      const candidateName = 'executor-result.json'
      await saveJson(outputDirectory, candidateName, candidate)
      const bytes = await readFile(path.join(outputDirectory, candidateName))
      candidateRef = {
        schema_version: INTEGRATION_SCHEMA_VERSION, artifact_id: 'artifact-' + id,
        task_id: supervisor.run.task_id, run_id: supervisor.run.run_id,
        kind: 'GENERATED_REPORT', relative_path: candidateName,
        sha256: hash(bytes), size_bytes: bytes.length, media_type: 'application/json',
        created_at: now(), producer: 'MINICODE',
      }
      recovery.lineage.register(createArtifactLineageRecord({
        artifact_ref: candidateRef, produced_by: domain.record.agent_id,
        produced_in_execution_domain: domain.record.execution_domain_id,
        produced_at_checkpoint: checkpointId, created_at: now(),
      }))
      checkpoint.observeCurrentArtifactRefs([candidateRef])
      phase = 'CHECKPOINT_FAILURE'
      await checkpoint.reach()
      const evidence = createEvidenceRef({
        ...binding, evidence_id: 'evidence-' + id, evidence_type: 'TEST_RESULT',
        produced_by: domain.record.agent_id, checkpoint_id: checkpointId,
        content_identity: evidenceContentIdentity(candidateRef), artifact_ref: candidateRef,
        assertion_supported: [criterionId], logical_sequence: 1,
      })
      await checkpoint.submitEvidence(evidence)
      phase = 'VALIDATION_FAILURE'
      const validator = new DeterministicEvidenceValidator({
        identity: 'validator-' + id,
        observe_evidence() {
          // Independent authority reads the persisted observation and compares to its hidden fixture.
          const observed = readFileSync(path.join(outputDirectory, candidateName))
          const value = JSON.parse(observed.toString('utf8')) as typeof candidate
          const passed = value.answer_sha256 === hash(probe) && value.answer_bytes === Buffer.byteLength(probe)
            && value.tool_executions === 1 && value.tool_result_consumed === true
          return {
            content_identity: hash(observed) + ':' + observed.length + ':application/json',
            test_result: { exit_code: passed ? 0 : 1, passed: passed ? 1 : 0, failed: passed ? 0 : 1 },
          }
        },
      })
      const validation = await checkpoint.validate(createValidationRequest({
        ...binding, validation_id: 'validation-' + id, checkpoint_id: checkpointId,
        validator_identity: validator.identity,
        assertions: [{ criterion_id: criterionId, description: handoff.acceptance_criteria[0]!.description,
          check: 'TEST_RESULT', evidence_type: 'TEST_RESULT' }],
        evidence_refs: [evidence], artifact_refs: [candidateRef],
        context_projection: { task_id: handoff.task_id, checkpoint_id: checkpointId },
        requested_by: supervisor.identity.agent_id, logical_sequence: 2,
      }), validator)
      validationStatus = validation.status
      await saveJson(outputDirectory, 'validation.json', validation)
      await checkpoint.applyDecision(createCheckpointDecision({
        decision_id: 'decision-' + id, checkpoint_id: checkpointId, validation_id: validation.validation_id,
        decision: validation.status === 'PASS' ? 'APPROVE_CONTINUE'
          : validation.status === 'FAIL' ? 'REJECT_RECOVER' : 'ESCALATE',
        decided_by: supervisor.identity.agent_id, reason_code: validation.reason_code, logical_sequence: 3,
      }))
      if (validation.status !== 'PASS') throw new Error('Independent validation did not pass')
      const valid = recovery.lineage.markValid(candidateRef.artifact_id)
      await saveJson(outputDirectory, 'lineage.json', parseArtifactLineageRecord(valid))
      phase = 'SNAPSHOT_FAILURE'
      const refs = {
        context_state_ref: await saveJson(outputDirectory, 'context.json', domain.context),
        workspace_state_ref: await saveJson(outputDirectory, 'workspace.json', {
          fixture_name: fixtureName, sha256: hash(probe), size_bytes: Buffer.byteLength(probe),
        }),
        permission_state_ref: await saveJson(outputDirectory, 'permission.json', {
          permission: domain.permission, resource_scope_ref: handoff.resource_scope_ref,
          allowed_files: [fixtureName], allowed_roots: [],
        }),
        budget_state_ref: await saveJson(outputDirectory, 'budget.json', await domain.budget.getLedgerSnapshot()),
      }
      await saveJson(outputDirectory, 'checkpoint.json', { contract: checkpoint.contract, decision: checkpoint.decision })
      const captured = createSnapshotAfterApprovedCheckpoint(checkpoint, {
        ...refs, snapshot_id: 'snapshot-' + id, execution_domain_id: domain.record.execution_domain_id,
        artifact_refs: [candidateRef], trace_position: trace.read().at(-1)?.sequence ?? 0, created_at: now(),
      })
      await saveJson(outputDirectory, 'snapshot.json', captured)
      const persisted = parseStableSnapshot(JSON.parse(await readFile(path.join(outputDirectory, 'snapshot.json'), 'utf8')))
      snapshot = (await recovery.snapshots.admit(persisted)).snapshot
      await domain.complete()
    } catch (error) {
      failureClass = error instanceof BudgetExceeded ? 'BUDGET_EXHAUSTED'
        : error instanceof PermissionDenied ? 'TOOL_PERMISSION_FAILURE' : phase
      if (domain.status === 'RUNNING' || domain.status === 'ADMITTED' || domain.status === 'WAITING_FOR_CHECKPOINT') {
        await domain.block()
      }
      const failure = await recovery.failures.record(createFailureRecord({
        ...binding, failure_id: 'failure-' + id, failure_class: failureClass,
        owner: { authority: failureClass, identity: supervisor.identity.agent_id },
        agent_id: domain.record.agent_id, execution_attempt_id: domain.record.execution_attempt_id,
        checkpoint_id: checkpointId, related_artifact_refs: candidateRef === undefined ? [] : [candidateRef],
        retryable: false, recoverable: false, safe_summary: 'Bounded experiment stopped at ' + failureClass,
        occurred_at: now(), sequence: trace.read().length + 1,
      }))
      const decision = await recovery.decisions.decide({
        recovery_id: 'recovery-' + id, recovery_attempt_id: 'recovery-attempt-' + id,
        source_failure_id: failure.failure_id, source_execution_domain_id: domain.record.execution_domain_id,
        source_agent_id: domain.record.agent_id, action: 'ABORT_BRANCH',
        owner: { authority: 'SUPERVISOR', identity: supervisor.identity.agent_id },
        reason: 'The bounded probe performs no automatic retry or replacement.', created_at: now(), sequence: trace.read().length + 1,
      })
      await saveJson(outputDirectory, 'failure.json', failure)
      await saveJson(outputDirectory, 'recovery.json', decision)
    }
    const ledger = await domain.budget.getLedgerSnapshot()
    const events = trace.read()
    const modelEvents = events.filter(event => event.event_type === 'MODEL_REQUESTED' || event.event_type === 'MODEL_RESPONDED')
    const executorEvents = events.filter(event => event.agent_id === domain.record.agent_id)
    const correlated = modelEvents.length > 0 && modelEvents.every(event => event.agent_id === domain.record.agent_id
      && event.provider_model_identity?.provider_id === selected.identity.provider_id
      && event.provider_model_identity.model_id === selected.identity.model_id
      && event.provider_model_identity.model_version === selected.identity.model_version)
      && executorEvents.every(event => event.execution_domain_id === domain.record.execution_domain_id
      && event.execution_attempt_id === domain.record.execution_attempt_id && event.handoff_id === handoff.handoff_id
      && event.handoff_revision === handoff.handoff_revision)
    const report = {
      mode: options.mode,
      status: domain.status === 'COMPLETED' && snapshot !== undefined && correlated && !trace.health().incomplete ? 'PASS' : 'FAIL',
      run_id: supervisor.run.run_id, domain: domain.record, model: selected.identity,
      http_requests: httpRequests, http_statuses: httpStatuses, tool_executions: toolExecutions,
      result_consumed: resultConsumed, identity_correlated: correlated,
      correlated_executor_event_count: executorEvents.length, validation_status: validationStatus,
      checkpoint_status: checkpoint.status, snapshot_id: snapshot?.snapshot_id, failure_class: failureClass,
      budget_consumed: ledger.consumed,
      reservations: ledger.reservations.map(item => ({ kind: item.operation.kind, state: item.state, accounting_quality: item.accounting_quality })),
      trace_health: trace.health(), created_at: now(),
    }
    await writeFile(path.join(outputDirectory, 'trace.jsonl'), trace.export(), { encoding: 'utf8', flag: 'wx' })
    await saveJson(outputDirectory, 'report.json', report)
    return report
  } finally {
    await providers.dispose()
    // workspace is the exact freshly created directory owned by this invocation.
    await rm(workspace, { recursive: true, force: true })
  }
}
