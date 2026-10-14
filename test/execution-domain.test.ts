import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  INTEGRATION_SCHEMA_VERSION,
  type BudgetLimits,
} from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits } from '../src/integration/supervisor-contract-v1/semantics.js'
import {
  ExecutionDomainRegistry,
  CheckpointBarrierViolationError,
  CheckpointRuntime,
  DeterministicEvidenceValidator,
  HandoffConflictError,
  HandoffStaleRevisionError,
  PermissionDenied,
  RuntimeContextFactory,
  FileResourceScope,
  TraceCollector,
  ToolRegistry,
  createBudgetGrant,
  createCheckpointContract,
  createCheckpointDecision,
  createEvidenceRef,
  createHandoffContract,
  createPermissionContext,
  createValidationRequest,
  deserializeHandoffContract,
  serializeHandoffContract,
  type AgentContext,
  type BudgetGrant,
  type ExecutionDomainAdmissionOptions,
  type HandoffCore,
} from '../src/runtime/index.js'
import { readFileTool } from '../src/tools/read-file.js'
import type { ToolDefinition } from '../src/tool.js'

const NOW = '2026-09-29T00:00:00.000Z'

function usage(overrides: Partial<ReturnType<typeof budgetAllocationForLimits>> = {}) {
  return {
    turns: 0,
    tool_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_amount_micros: 0,
    provider_attempts: 0,
    agent_attempts: 0,
    revisions: 0,
    ...overrides,
  }
}

function limits(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  return {
    max_turns: 10,
    max_tool_calls: 10,
    max_input_tokens: 1_000,
    max_output_tokens: 1_000,
    max_provider_attempts: 10,
    max_agent_attempts: 10,
    max_revisions: 10,
    ...overrides,
  }
}

function grant(input: {
  grant_id: string
  root_grant_id: string
  allocation_sequence: number
  task_id: string
  run_id: string
  revision_no: number
  limits: BudgetLimits
  root_limits: BudgetLimits
  allocated_before: ReturnType<typeof usage>
  parent_grant_id?: string
  parent_usage_ack_id?: string
  scope?: 'INITIAL_EXECUTION' | 'REVISION_EXECUTION' | 'SEALED_CHILD_EXECUTION'
}): BudgetGrant {
  return createBudgetGrant({
    schema_version: INTEGRATION_SCHEMA_VERSION,
    grant_id: input.grant_id,
    root_grant_id: input.root_grant_id,
    allocation_sequence: input.allocation_sequence,
    task_id: input.task_id,
    run_id: input.run_id,
    scope: input.scope ?? (
      input.allocation_sequence === 0
        ? 'INITIAL_EXECUTION'
        : 'REVISION_EXECUTION'
    ),
    revision_no: input.revision_no,
    issued_by: 'SUPERVISOR',
    accounting_owner: 'MINICODE_RUNTIME',
    issued_at: NOW,
    ...(input.parent_grant_id === undefined
      ? {}
      : { parent_grant_id: input.parent_grant_id }),
    ...(input.parent_usage_ack_id === undefined
      ? {}
      : { parent_usage_ack_id: input.parent_usage_ack_id }),
    allocated_before: input.allocated_before,
    root_limits: input.root_limits,
    limits: input.limits,
  })
}

function supervisorContext(taskId = 'task-domain-001'): AgentContext {
  return new RuntimeContextFactory({ namespace: 'phase941-tests' }).create({
    task_id: taskId,
    run_id: 'run-supervisor-001',
    session_id: 'session-domain-001',
    agent_id: 'agent-supervisor-001',
    agent_role: 'supervisor',
  })
}

function handoffCore(overrides: Partial<HandoffCore> = {}): HandoffCore {
  return {
    schema_version: 'minicode-execution-domain/v1',
    handoff_id: 'handoff-domain-001',
    assignment_id: 'assignment-domain-001',
    handoff_revision: 0,
    task_id: 'task-domain-001',
    parent_task_id: 'task-domain-001',
    source_agent_id: 'agent-supervisor-001',
    target_role: 'executor',
    objective: 'Read the assigned fixture file and report its content.',
    constraints: ['Use only the admitted file resource.'],
    inputs: [{ name: 'fixture', value: 'phase-9.4.1' }],
    artifact_refs: [],
    allowed_tools: ['read_file'],
    resource_scope_ref: 'resource-domain-001',
    budget_ref: 'grant-domain-child-001',
    budget_limit: limits({ max_tool_calls: 3 }),
    expected_outputs: ['A bounded read result.'],
    acceptance_criteria: [{
      id: 'criterion-read',
      description: 'The assigned file is read successfully.',
    }],
    mandatory_checkpoints: [],
    context_refs: ['task-contract-domain-001'],
    dependency_refs: [],
    ...overrides,
  }
}

function baseOptions(
  handoff: HandoffCore,
  parentBudgetGrant: BudgetGrant,
  childBudgetGrant: BudgetGrant,
  context: AgentContext,
  overrides: Partial<ExecutionDomainAdmissionOptions> = {},
): ExecutionDomainAdmissionOptions {
  const parentPermission = createPermissionContext({
    agent_id: context.identity.agent_id,
    agent_role: context.identity.agent_role,
    allowed_tools: ['read_file'],
    policy_version: 'phase941-parent-policy',
  })
  return {
    handoff: createHandoffContract(handoff),
    supervisor_context: context,
    parent_permission: parentPermission,
    parent_budget_grant: parentBudgetGrant,
    child_budget_grant: childBudgetGrant,
    base_tools: new ToolRegistry([
      readFileTool as ToolDefinition<unknown>,
    ]),
    trace: new TraceCollector(context.run, {
      clock: () => new Date(NOW),
    }),
    ...overrides,
  }
}

function budgetLineage(taskId = 'task-domain-001') {
  const rootLimits = limits()
  const parentLimits = limits({
    max_turns: 4,
    max_tool_calls: 4,
    max_input_tokens: 400,
    max_output_tokens: 400,
    max_provider_attempts: 4,
    max_agent_attempts: 4,
    max_revisions: 4,
  })
  const childLimits = limits({
    max_turns: 3,
    max_tool_calls: 3,
    max_input_tokens: 300,
    max_output_tokens: 300,
    max_provider_attempts: 3,
    max_agent_attempts: 3,
    max_revisions: 3,
  })
  const root = grant({
    grant_id: 'grant-domain-parent-001',
    root_grant_id: 'grant-domain-root-001',
    allocation_sequence: 0,
    task_id: taskId,
    run_id: 'run-supervisor-001',
    revision_no: 0,
    root_limits: rootLimits,
    limits: parentLimits,
    allocated_before: usage(),
  })
  const childOne = grant({
    grant_id: 'grant-domain-child-001',
    root_grant_id: root.grant_id.replace('parent', 'root'),
    allocation_sequence: 1,
    task_id: taskId,
    run_id: 'run-supervisor-001',
    revision_no: 1,
    root_limits: rootLimits,
    limits: childLimits,
    allocated_before: budgetAllocationForLimits(root),
    parent_grant_id: root.grant_id,
    parent_usage_ack_id: 'ack-domain-parent-001',
  })
  const childTwo = grant({
    grant_id: 'grant-domain-child-002',
    root_grant_id: root.grant_id.replace('parent', 'root'),
    allocation_sequence: 2,
    task_id: taskId,
    run_id: 'run-supervisor-001',
    revision_no: 2,
    root_limits: rootLimits,
    limits: childLimits,
    allocated_before: {
      turns: 7,
      tool_calls: 7,
      input_tokens: 700,
      output_tokens: 700,
      cost_amount_micros: 0,
      provider_attempts: 7,
      agent_attempts: 7,
      revisions: 7,
    },
    parent_grant_id: childOne.grant_id,
    parent_usage_ack_id: 'ack-domain-child-001',
  })
  return { root, childOne, childTwo }
}

describe('Phase 9.4.1 Execution Domain and structured Handoff', () => {
  it('creates a canonical immutable Handoff and rejects tampered digests', () => {
    const handoff = createHandoffContract(handoffCore())
    const serialized = serializeHandoffContract(handoff)
    const roundTripped = deserializeHandoffContract(serialized)

    assert.deepEqual(roundTripped, handoff)
    assert.equal(serializeHandoffContract(roundTripped), serialized)
    assert.ok(Object.isFrozen(handoff))
    assert.ok(Object.isFrozen(handoff.constraints))
    assert.ok(Object.isFrozen(handoff.budget_limit))

    assert.throws(
      () => deserializeHandoffContract(JSON.stringify({
        ...handoff,
        objective: 'tampered objective',
      })),
      /digest mismatch/,
    )
  })

  it('isolates Executor identity, resources, tools, budget, and trace correlation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-phase941-'))
    const firstFile = path.join(root, 'first.txt')
    const secondFile = path.join(root, 'second.txt')
    await writeFile(firstFile, 'first-domain-content', 'utf8')
    await writeFile(secondFile, 'second-domain-content', 'utf8')

    try {
      const context = supervisorContext()
      const lineage = budgetLineage()
      const parentScope = await FileResourceScope.create({
        context,
        policy_version: 'phase941-parent-resource-policy',
        resolution_base: root,
        allowed_roots: [root],
        scope_id: 'resource-domain-parent',
      })
      const trace = new TraceCollector(context.run, {
        clock: () => new Date(NOW),
      })
      const registry = new ExecutionDomainRegistry()
      const firstHandoff = handoffCore({
        handoff_id: 'handoff-domain-first',
        assignment_id: 'assignment-domain-first',
        resource_scope_ref: 'resource-domain-first',
        budget_ref: lineage.childOne.grant_id,
        budget_limit: lineage.childOne.limits,
        target_agent_id: 'agent-executor-first',
      })
      const secondHandoff = handoffCore({
        handoff_id: 'handoff-domain-second',
        assignment_id: 'assignment-domain-second',
        resource_scope_ref: 'resource-domain-second',
        budget_ref: lineage.childTwo.grant_id,
        budget_limit: lineage.childTwo.limits,
        target_agent_id: 'agent-executor-second',
      })

      const first = await registry.admit(baseOptions(
        firstHandoff,
        lineage.root,
        lineage.childOne,
        context,
        {
          parent_resource_scope: parentScope,
          resource_scope: {
            ref: 'resource-domain-first',
            allowed_roots: [],
            allowed_files: [firstFile],
          },
          trace,
        },
      ))
      const second = await registry.admit(baseOptions(
        secondHandoff,
        lineage.childOne,
        lineage.childTwo,
        context,
        {
          parent_resource_scope: parentScope,
          resource_scope: {
            ref: 'resource-domain-second',
            allowed_roots: [],
            allowed_files: [secondFile],
          },
          trace,
        },
      ))

      const firstDomain = first.domain
      const secondDomain = second.domain
      assert.equal(first.kind, 'ADMITTED')
      assert.equal(second.kind, 'ADMITTED')
      assert.notEqual(firstDomain.context.identity.agent_id, secondDomain.context.identity.agent_id)
      assert.notEqual(firstDomain.record.execution_domain_id, secondDomain.record.execution_domain_id)
      assert.deepEqual(firstDomain.tools.list().map(tool => tool.name), ['read_file'])
      assert.deepEqual(secondDomain.tools.list().map(tool => tool.name), ['read_file'])

      assert.throws(
        () => firstDomain.tools.assertRuntime(secondDomain.context, trace),
        /context does not match/,
      )
      assert.throws(
        () => firstDomain.resource_scope?.assertOwner(secondDomain.context),
        /does not match AgentContext/,
      )
      assert.throws(
        () => firstDomain.budget.assertContext(secondDomain.context),
        /does not match AgentContext/,
      )

      await firstDomain.start()
      await secondDomain.start()
      const firstResult = await firstDomain.tools.execute(
        'read_file',
        { path: 'first.txt' },
        { cwd: root },
      )
      assert.equal(firstResult.ok, true)
      assert.match(firstResult.output, /first-domain-content/)
      await assert.rejects(
        firstDomain.tools.execute(
          'read_file',
          { path: 'second.txt' },
          { cwd: root },
        ),
        error => error instanceof PermissionDenied,
      )

      const secondResult = await secondDomain.tools.execute(
        'read_file',
        { path: 'second.txt' },
        { cwd: root },
      )
      assert.equal(secondResult.ok, true)
      assert.match(secondResult.output, /second-domain-content/)

      await firstDomain.budget.consume(
        { operation_id: 'domain-first-tool', kind: 'TOOL_CALL' },
        { tool_calls: 1 },
      )
      assert.equal((await firstDomain.budget.getContext()).consumed.tool_calls, 1)
      assert.equal((await secondDomain.budget.getContext()).consumed.tool_calls, 0)
      await assert.rejects(
        firstDomain.budget.consume(
          {
            operation_id: 'cross-domain-budget',
            kind: 'TOOL_CALL',
            actor: secondDomain.context.identity,
          },
          { tool_calls: 1 },
        ),
        /actor must match BudgetManager identity/,
      )

      await firstDomain.complete()
      assert.equal(firstDomain.status, 'COMPLETED')
      const correlated = trace.read().filter(event =>
        event.execution_domain_id === firstDomain.record.execution_domain_id,
      )
      assert.ok(correlated.length >= 3)
      assert.ok(correlated.every(event => event.handoff_id === firstDomain.handoff.handoff_id))
      assert.ok(correlated.every(event => event.handoff_revision === 0))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('makes duplicate delivery idempotent and rejects conflicts and stale revisions', async () => {
    const context = supervisorContext('task-domain-replay')
    const lineage = budgetLineage('task-domain-replay')
    const registry = new ExecutionDomainRegistry()
    const initial = handoffCore({
      handoff_id: 'handoff-replay-initial',
      assignment_id: 'assignment-replay',
      task_id: 'task-domain-replay',
      parent_task_id: 'task-domain-replay',
      source_agent_id: context.identity.agent_id,
      allowed_tools: [],
      resource_scope_ref: 'none',
      budget_ref: lineage.childOne.grant_id,
      budget_limit: lineage.childOne.limits,
      target_agent_id: 'agent-replay-initial',
    })
    const initialOptions = baseOptions(
      initial,
      lineage.root,
      lineage.childOne,
      context,
      {
        base_tools: new ToolRegistry([]),
        parent_permission: createPermissionContext({
          agent_id: context.identity.agent_id,
          agent_role: context.identity.agent_role,
          allowed_tools: [],
          policy_version: 'phase941-replay-parent-policy',
        }),
      },
    )
    const admitted = await registry.admit(initialOptions)
    const duplicate = await registry.admit(initialOptions)
    assert.equal(duplicate.kind, 'DUPLICATE')
    assert.equal(duplicate.domain, admitted.domain)

    const conflict = createHandoffContract({
      ...initial,
      objective: 'A different objective under the same handoff identity.',
    })
    await assert.rejects(
      registry.admit({ ...initialOptions, handoff: conflict }),
      error => error instanceof HandoffConflictError,
    )

    const revised = handoffCore({
      ...initial,
      handoff_id: 'handoff-replay-revised',
      handoff_revision: 1,
      target_agent_id: 'agent-replay-revised',
      previous_contract_digest: admitted.domain.handoff.contract_digest,
      revision_reason: 'Replace the original Executor handoff.',
      supersedes_handoff_id: initial.handoff_id,
      budget_ref: lineage.childTwo.grant_id,
      budget_limit: lineage.childTwo.limits,
    })
    await registry.admit({
      ...initialOptions,
      handoff: createHandoffContract(revised),
      parent_budget_grant: lineage.childOne,
      child_budget_grant: lineage.childTwo,
    })

    const stale = createHandoffContract({
      ...initial,
      handoff_id: 'handoff-replay-stale',
      target_agent_id: 'agent-replay-stale',
    })
    await assert.rejects(
      registry.admit({ ...initialOptions, handoff: stale }),
      error => error instanceof HandoffStaleRevisionError,
    )
  })

  it('pauses real domain execution behind a Checkpoint barrier until approval', async () => {
    const context = supervisorContext('task-domain-checkpoint')
    const lineage = budgetLineage('task-domain-checkpoint')
    const registry = new ExecutionDomainRegistry()
    const handoff = handoffCore({
      handoff_id: 'handoff-domain-checkpoint',
      assignment_id: 'assignment-domain-checkpoint',
      task_id: 'task-domain-checkpoint',
      parent_task_id: 'task-domain-checkpoint',
      source_agent_id: context.identity.agent_id,
      target_agent_id: 'agent-checkpoint-executor',
      mandatory_checkpoints: ['checkpoint-domain-001'],
      budget_ref: lineage.childOne.grant_id,
      budget_limit: lineage.childOne.limits,
    })
    const admitted = await registry.admit(baseOptions(
      handoff,
      lineage.root,
      lineage.childOne,
      context,
    ))
    const domain = admitted.domain
    await domain.start()
    await assert.rejects(domain.complete(), /Mandatory Checkpoint/)
    const checkpointContract = createCheckpointContract({
      checkpoint_id: 'checkpoint-domain-001',
      checkpoint_type: 'MANDATORY',
      execution_domain_id: domain.record.execution_domain_id,
      handoff_id: domain.handoff.handoff_id,
      handoff_revision: domain.handoff.handoff_revision,
      handoff_contract_digest: domain.handoff.contract_digest,
      trigger: {
        code: 'TESTS_COMPLETED',
        owner: domain.record.executor_id,
        causal_event_ref: 'event-domain-checkpoint-001',
      },
      required_evidence: [{
        criterion_id: 'criterion-read',
        evidence_type: 'TEST_RESULT',
      }],
      acceptance_criteria_ref: {
        handoff_criteria_ids: ['criterion-read'],
      },
      created_by: context.identity.agent_id,
      logical_sequence: 0,
    })
    const checkpoint = new CheckpointRuntime({
      contract: checkpointContract,
      handoff: domain.handoff,
      execution_domain: domain,
      control_authority_id: context.identity.agent_id,
    })

    await assert.rejects(domain.complete(), /Mandatory Checkpoint/)
    await checkpoint.reach()
    assert.equal(domain.status, 'WAITING_FOR_CHECKPOINT')
    await assert.rejects(
      domain.tools.execute('read_file', { path: 'blocked.txt' }, { cwd: process.cwd() }),
      error => error instanceof CheckpointBarrierViolationError,
    )

    let modelCalls = 0
    await assert.rejects(
      domain.runtime.runTurn({
        model: {
          async next() {
            modelCalls += 1
            return { type: 'assistant', content: 'should not run' }
          },
        },
        tools: domain.tools,
        messages: [{ role: 'user', content: 'continue' }],
        cwd: process.cwd(),
      }),
      error => error instanceof CheckpointBarrierViolationError,
    )
    assert.equal(modelCalls, 0)
    await assert.rejects(
      domain.complete(),
      error => error instanceof CheckpointBarrierViolationError,
    )

    const evidence = createEvidenceRef({
      evidence_id: 'evidence-domain-checkpoint-001',
      evidence_type: 'TEST_RESULT',
      produced_by: domain.record.executor_id,
      execution_domain_id: domain.record.execution_domain_id,
      checkpoint_id: checkpoint.contract.checkpoint_id,
      handoff_id: domain.handoff.handoff_id,
      handoff_revision: domain.handoff.handoff_revision,
      content_identity: 'test-result:domain-checkpoint-v1',
      assertion_supported: ['criterion-read'],
      logical_sequence: 1,
    })
    await checkpoint.submitEvidence(evidence)
    const assertionDescription = domain.handoff.acceptance_criteria
      .find(item => item.id === 'criterion-read')?.description
    assert.ok(assertionDescription)
    const validation = await checkpoint.validate(
      createValidationRequest({
        validation_id: 'validation-domain-checkpoint-001',
        checkpoint_id: checkpoint.contract.checkpoint_id,
        execution_domain_id: domain.record.execution_domain_id,
        handoff_id: domain.handoff.handoff_id,
        handoff_revision: domain.handoff.handoff_revision,
        handoff_contract_digest: domain.handoff.contract_digest,
        validator_identity: 'validator-domain-checkpoint-001',
        assertions: [{
          criterion_id: 'criterion-read',
          description: assertionDescription,
          evidence_type: 'TEST_RESULT',
        }],
        evidence_refs: [evidence],
        context_projection: {
          task_id: domain.record.task_id,
          checkpoint_id: checkpoint.contract.checkpoint_id,
        },
        requested_by: context.identity.agent_id,
        logical_sequence: 2,
      }),
      new DeterministicEvidenceValidator({
        identity: 'validator-domain-checkpoint-001',
        observe_evidence: current => ({
          content_identity: current.content_identity,
          test_result: { exit_code: 0, passed: 1, failed: 0 },
        }),
      }),
    )
    assert.equal(validation.status, 'PASS')
    await checkpoint.applyDecision(createCheckpointDecision({
      decision_id: 'decision-domain-checkpoint-001',
      idempotency_key: 'decision-domain-checkpoint-key',
      checkpoint_id: checkpoint.contract.checkpoint_id,
      validation_id: validation.validation_id,
      decision: 'APPROVE_CONTINUE',
      decided_by: context.identity.agent_id,
      reason_code: 'VALIDATION_PASSED',
      logical_sequence: 3,
    }))

    assert.equal(domain.status, 'RUNNING')
    await domain.complete()
    assert.equal(domain.status, 'COMPLETED')
    assert.ok(domain.trace.read().some(event => (
      event.status === 'BLOCKED'
      && event.error_metadata?.code === 'CHECKPOINT_BARRIER_VIOLATION'
    )))
  })
})
