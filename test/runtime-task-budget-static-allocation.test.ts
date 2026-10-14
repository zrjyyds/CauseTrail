import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { StaticTaskBudgetAllocation, type StaticTaskBudgetInput } from '../src/multi-agent/static-task-budget-allocation.js'
import { BUDGET_USAGE_KEYS, addBudgetUsage, createBudgetUsage, createBudgetGrant, createPermissionContext,
  RuntimeContextFactory, ProviderRegistry, ExplicitModelRouter, createOpenAIResponsesProvider,
  createOpenAICompatibleProvider,
  createProviderConfiguration, createModelCapability, ScopedToolRegistry, InMemoryBudgetLedgerStore,
  type BudgetUsage, type ExecutionDomainAdmissionOptions } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import { SupervisorPlanningService } from '../src/multi-agent/supervisor-planning-service.js'
import { budgetGrantDigest } from '../src/runtime/budget/index.js'
import { ExecutorSingleStepBridge } from '../src/multi-agent/executor-single-step-bridge.js'
import { fullChain, blocked, NOW } from './semantic-review-control-adoption-fixture.js'
import { setup } from './executor-single-step-fixture.js'

let sequence = 0
function input(supervisor: Partial<BudgetUsage> = {}, executor: Partial<BudgetUsage> = {}): StaticTaskBudgetInput {
  const id = ++sequence
  const supervisorContext = new RuntimeContextFactory({ namespace: 'static-budget-tests' }).create({
    task_id: `task-static-${id}`, run_id: `run-static-${id}`, session_id: `session-static-${id}`,
    agent_id: `supervisor-static-${id}`, agent_role: 'supervisor' })
  const base = createBudgetUsage({ turns: 4, tool_calls: 4, input_tokens: 100000, output_tokens: 10000,
    cost_amount_micros: 100000, provider_attempts: 4, agent_attempts: 4, revisions: 4 })
  const supervisorAllocation = createBudgetUsage({ ...base, ...supervisor })
  const executorAllocation = createBudgetUsage({ ...base, ...executor })
  return { supervisorContext, executorId: `executor-static-${id}`, authorizationId: `authorization-static-${id}`,
    issuedAt: NOW, supervisorAllocation, executorAllocation, taskCap: addBudgetUsage(supervisorAllocation, executorAllocation) }
}
function allocation(supervisor: Partial<BudgetUsage> = {}, executor: Partial<BudgetUsage> = {}) {
  return StaticTaskBudgetAllocation.create(input(supervisor, executor))
}
function success(usage = true, outputTokens = 4, text = 'offline response') {
  return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text }] }],
    ...(usage ? { usage: { input_tokens: 3, output_tokens: outputTokens, total_tokens: 3 + outputTokens } } : {}) }), { status: 200 })
}
async function requests(owner: StaticTaskBudgetAllocation, options: {
  retry?: boolean; noUsage?: boolean; sleep?: () => Promise<void>; authorization?: () => void;
  outputTokens?: number; reply?: (body: string) => string
} = {}) {
  const model = { provider_id: 'static-offline-responses', model_id: 'offline-model', model_version: 'offline' }
  let calls = 0
  const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: model.provider_id,
    type: 'openai-responses', base_url: 'https://offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
    options: { max_retries: options.retry ? 1 : 0, max_output_tokens: 64 } }), {
    credentialResolver: () => 'STATIC_ALLOCATION_OFFLINE_SENTINEL', sleep: options.sleep ?? (async () => {}),
    fetchImpl: async (_url, init) => ++calls === 1 && options.retry ? new Response('{}', { status: 503 })
      : success(!options.noUsage, options.outputTokens, options.reply?.(String(init?.body))) })
  const registry = new ProviderRegistry(); registry.registerProvider(provider)
  const router = new ExplicitModelRouter(registry, { supervisor: model })
  const runtime = await owner.supervisorRuntime(router)
  const tools = new ScopedToolRegistry({ base: new ToolRegistry([]), context: owner.supervisorContext, trace: owner.trace,
    permission: createPermissionContext({ agent_id: owner.supervisorContext.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: [], policy_version: 'static-budget-offline' }) })
  return { router, runtime, calls: () => calls, run: () => runtime.runRoutedTurn({ tools, cwd: '.', maxSteps: 1,
    messages: [{ role: 'user', content: 'offline allocation request' }] }, { execution_authorization: options.authorization }) }
}
function admission(app: Awaited<ReturnType<typeof setup>>): ExecutionDomainAdmissionOptions {
  return { handoff: app.candidate.handoff, supervisor_context: app.context,
    parent_permission: createPermissionContext({ agent_id: app.context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['read_file', 'list_files'], policy_version: 'step-control' }), parent_resource_scope: app.scope,
    parent_budget_grant: app.parent, child_budget_grant: app.child, base_tools: app.tools }
}

describe('Trusted static task allocation and ownership', () => {
  it('allocates both existing grants under a fixed trusted cap', () => {
    const owner = allocation()
    assert.deepEqual(addBudgetUsage(owner.supervisorAllocation, owner.executorAllocation), owner.taskCap)
    assert.equal(owner.executorGrant.parent_grant_id, owner.supervisorGrant.grant_id)
    assert.deepEqual(owner.executorGrant.allocated_before, owner.supervisorAllocation)
    assert.deepEqual(owner.executorGrant.root_limits, owner.supervisorGrant.root_limits)
  })
  for (const key of BUDGET_USAGE_KEYS) {
    it(`rejects combined over-allocation of ${key} before creating a ledger`, () => {
      const raw = input()
      assert.throws(() => StaticTaskBudgetAllocation.create({ ...raw, taskCap: { ...raw.taskCap, [key]: raw.taskCap[key] - 1 } }),
        new RegExp(`TASK_BUDGET_ALLOCATION_EXCEEDED:${key}`))
    })
    it(`rejects a single role exceeding the task cap in ${key}`, () => {
      const raw = input()
      assert.throws(() => StaticTaskBudgetAllocation.create({ ...raw, supervisorAllocation: { ...raw.supervisorAllocation, [key]: raw.taskCap[key] + 1 } }),
        /TASK_BUDGET_ALLOCATION_EXCEEDED/)
    })
    for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      it(`rejects invalid ${key}=${value}`, () => {
        const raw = input()
        for (const field of ['taskCap', 'supervisorAllocation', 'executorAllocation'] as const) {
          assert.throws(() => StaticTaskBudgetAllocation.create({ ...raw, [field]: { ...raw[field], [key]: value } }))
        }
      })
    }
  }
  it('rejects overflow when adding two individually valid allocations', () => {
    const raw = input()
    assert.throws(() => StaticTaskBudgetAllocation.create({ ...raw,
      supervisorAllocation: { ...raw.supervisorAllocation, turns: Number.MAX_SAFE_INTEGER },
      executorAllocation: { ...raw.executorAllocation, turns: 1 } }))
  })
  it('deadline is an inherited time constraint rather than an additive allowance', async () => {
    const raw = input()
    const owner = StaticTaskBudgetAllocation.create({ ...raw, deadline: '2026-10-14T00:01:00Z' })
    assert.equal(owner.supervisorGrant.deadline, owner.executorGrant.deadline)
    const app = await requests(owner)
    await assert.rejects(app.run(), /BudgetExceeded/); assert.equal(app.calls(), 0)
    assert.throws(() => StaticTaskBudgetAllocation.create({ ...input(), deadline: NOW }))
  })
  it('copies and freezes trusted configuration, which model budget fields cannot change', () => {
    const raw = input(); const owner = StaticTaskBudgetAllocation.create(raw)
    assert.notEqual(owner.taskCap, raw.taskCap)
    assert.ok(Object.isFrozen(owner.taskCap)); assert.ok(Object.isFrozen(owner.supervisorGrant))
    assert.throws(() => Object.assign(owner, { taskCap: createBudgetUsage({ turns: 999 }) }), TypeError)
    const modelPlan = { budget: createBudgetUsage({ provider_attempts: 99999 }) }
    assert.notDeepEqual(modelPlan.budget, owner.executorAllocation)
    assert.equal(StaticTaskBudgetAllocation.create(raw), owner)
  })
  it('same Task/Run cannot silently replace configuration, authority, or identities', () => {
    const raw = input(); StaticTaskBudgetAllocation.create(raw)
    for (const changed of [{ ...raw, authorizationId: 'another-authorization' }, { ...raw, executorId: 'another-executor' },
      { ...raw, taskCap: { ...raw.taskCap, turns: raw.taskCap.turns + 1 } }]) {
      assert.throws(() => StaticTaskBudgetAllocation.create(changed), /TASK_BUDGET_ALLOCATION_CONFLICT/)
    }
  })
  it('requires a supervisor context and distinct executor identity', () => {
    const raw = input()
    assert.throws(() => StaticTaskBudgetAllocation.create({ ...raw, executorId: raw.supervisorContext.identity.agent_id }), /TASK_BUDGET_ROLE_IDENTITY_INVALID/)
    assert.throws(() => StaticTaskBudgetAllocation.create({ ...raw, supervisorContext: {
      ...raw.supervisorContext, identity: { ...raw.supervisorContext.identity, agent_role: 'executor' } } }), /TASK_BUDGET_ROLE_IDENTITY_INVALID/)
  })
})

describe('Actual role Runtime request, tool and retry enforcement', () => {
  it('supervisor cannot borrow untouched executor allowance or reset through recreation', async () => {
    const raw = input({ provider_attempts: 1 }, { provider_attempts: 10 })
    const owner = StaticTaskBudgetAllocation.create(raw); const app = await requests(owner)
    await app.run(); await assert.rejects(app.run(), /BudgetExceeded/)
    const again = StaticTaskBudgetAllocation.create(raw)
    assert.equal(await again.supervisorRuntime(app.router), app.runtime)
    assert.equal(await again.supervisorBudget(), await owner.supervisorBudget())
    await assert.rejects(app.run(), /BudgetExceeded/); assert.equal(app.calls(), 1)
    const view = await owner.snapshot(); assert.equal(view.supervisor!.consumed.provider_attempts, 1)
    assert.equal(view.executor, undefined); assert.equal(view.reserved.provider_attempts, 0)
  })
  it('initial supervisor allowance zero prevents physical fetch', async () => {
    const app = await requests(allocation({ provider_attempts: 0 }))
    await assert.rejects(app.run(), /BudgetExceeded/); assert.equal(app.calls(), 0)
  })
  it('a model-proposed inflated budget is rejected by actual planning and cannot enlarge grants', async () => {
    const owner = allocation({ provider_attempts: 1 })
    const app = await requests(owner, { reply: body => {
      const message = JSON.parse(body).input.find((item: { role: string }) => item.role === 'user')
      const request = JSON.parse(typeof message.content === 'string' ? message.content : message.content[0].text)
      return JSON.stringify({ binding: request.binding, budget: { max_provider_attempts: 99999 },
        plan: { schemaVersion: '1.0', planId: 'inflated-budget-plan', objective: request.task.objective, assumptions: [],
          constraints: request.task.requiredConstraints, successCriteria: request.task.acceptanceBaseline,
          steps: [{ id: 'A', title: 'Proposal only', description: 'No execution authority', dependsOn: [], allowedTools: ['none'],
            expectedInputs: [], expectedOutputs: [], successCriteria: [], maxAttempts: 1, optional: false }], createdAt: NOW, revision: 1 },
        stepResources: [{ stepId: 'A', resourceIds: [] }] })
    } })
    const context = owner.supervisorContext
    const result = await new SupervisorPlanningService(app.runtime).createPlan({ objective: 'Trusted task', requiredConstraints: [],
      authorizedTools: [], authorizedResources: [], acceptanceBaseline: [{ id: 'acceptance', type: 'tool_not_called', target: 'run_command' }],
      baselineRevision: 1, identity: { task_id: context.run.task_id, run_id: context.run.run_id,
        session_id: context.run.session_id, agent_id: context.identity.agent_id }, maxSteps: 1, maxStepAttempts: 1,
      callBudget: { grantId: owner.supervisorGrant.grant_id, grantDigest: budgetGrantDigest(owner.supervisorGrant) } })
    assert.equal(result.ok, false)
    if (result.ok) assert.fail('Model budget must never become task authority')
    assert.equal(result.stage, 'PARSE'); assert.equal(app.calls(), 1)
    assert.equal(owner.supervisorGrant.limits.max_provider_attempts, 1)
    await assert.rejects(app.run(), /BudgetExceeded/); assert.equal(app.calls(), 1)
    assert.equal((await owner.snapshot()).executor, undefined)
  })
  it('actual token overrun remains visible rather than being truncated to the static allowance', async () => {
    const owner = allocation({ output_tokens: 8 }, { output_tokens: 0 })
    const app = await requests(owner, { outputTokens: 80 }); await app.run()
    const view = await owner.snapshot()
    assert.equal(view.consumed.output_tokens, 80); assert.deepEqual(view.accountingExceeded, ['output_tokens'])
    assert.equal(view.hasEstimatedUsage, false); assert.equal(view.realCostHardCap, 'NOT_SUPPORTED')
    await assert.rejects(app.run(), /BudgetExceeded/); assert.equal(app.calls(), 1)
  })
  it('different Tasks and Runs keep independent allocation and consumption', async () => {
    const first = allocation({ provider_attempts: 1 }); const second = allocation({ provider_attempts: 1 })
    const a = await requests(first); const b = await requests(second)
    await a.run(); assert.equal((await second.snapshot()).consumed.provider_attempts, 0)
    await b.run(); assert.equal(b.calls(), 1)
    assert.notEqual((await first.snapshot()).supervisor!.ledger_id, (await second.snapshot()).supervisor!.ledger_id)
    const raw = input(); const one = StaticTaskBudgetAllocation.create(raw)
    const two = StaticTaskBudgetAllocation.create({ ...raw, supervisorContext: { ...raw.supervisorContext,
      run: { ...raw.supervisorContext.run, run_id: 'different-run' } } })
    assert.notEqual(one, two); assert.notEqual(one.supervisorGrant.grant_id, two.supervisorGrant.grant_id)
  })
  it('executor exhausted Attempt allocation cannot borrow supervisor allowance', async () => {
    const owner = allocation({}, { provider_attempts: 0 }); const app = await setup({ taskBudget: owner })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.code, 'STEP_BUDGET_INSUFFICIENT'); assert.equal(result.stepExecuted, false)
    assert.equal(app.provider.calls().length, 0); assert.equal(app.calls.read, 0)
    assert.equal((await owner.snapshot()).consumed.provider_attempts, 0)
  })
  it('executor tool allowance zero prevents the execution body', async () => {
    const owner = allocation({}, { tool_calls: 0 }); const app = await setup({ taskBudget: owner })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.code, 'STEP_BUDGET_INSUFFICIENT'); assert.equal(app.calls.read, 0)
    assert.equal(app.provider.calls().length, 0)
    assert.equal((await owner.snapshot()).executor!.consumed.tool_calls, 0)
  })
  it('tool allowance occupied during model response is checked again before the actual memory body', async () => {
    const owner = allocation({}, { tool_calls: 1 })
    let reservationId = ''
    const app = await setup({ taskBudget: owner, beforeModelResult: async () => {
      const receipt = await app.domain.budget.reserve({ operation_id: 'trusted-held-tool-slot', kind: 'TOOL_CALL' }, { tool_calls: 1 })
      reservationId = receipt.reservation.reservation_id
    } })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.stepExecuted, false); assert.equal(app.calls.read, 0)
    assert.equal(app.provider.calls().length, 1)
    assert.equal((await owner.snapshot()).executor!.consumed.provider_attempts, 1)
    assert.equal((await owner.snapshot()).executor!.consumed.tool_calls, 0)
    await app.domain.budget.release(reservationId, 'OFFLINE_HELD_SLOT_FINISHED_WITHOUT_DISPATCH')
    assert.equal((await owner.snapshot()).reserved.tool_calls, 0)
  })
  for (const change of ['cancel', 'block', 'revoke', 'none'] as const) {
    it(`allocated Executor retry: ${change} preserves dispatch guards and conservative failed Usage`, async () => {
      const owner = allocation({}, { provider_attempts: 3 })
      const app = await setup({ taskBudget: owner })
      let fetches = 0
      let statusAtRevocation = ''
      const model = { provider_id: 'allocated-executor-chat', model_id: 'offline-executor-chat', model_version: 'offline' }
      const provider = createOpenAICompatibleProvider(createProviderConfiguration({ provider_id: model.provider_id,
        type: 'openai-compatible', base_url: 'https://offline.invalid/v1', auth_reference: 'env:STATIC_EXECUTOR_OFFLINE_KEY',
        models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
        options: { max_retries: 1, max_output_tokens: 64 } }), {
        credentialResolver: () => 'STATIC_EXECUTOR_OFFLINE_SENTINEL', sleep: async () => {
          if (change === 'cancel') await app.domain.cancel()
          if (change === 'block') await app.domain.block()
          if (change === 'revoke') { app.approvals.clear(); statusAtRevocation = app.domain.status }
        }, fetchImpl: async () => {
          if (++fetches === 1) return new Response('{}', { status: 503 })
          const message = fetches === 2 ? { role: 'assistant', content: null, tool_calls: [{ id: 'allocated-retry-tool', type: 'function',
            function: { name: 'read_file', arguments: JSON.stringify({ path: 'test/fixtures/supervisor-contract-v1/valid_identity.json' }) } }] }
            : { role: 'assistant', content: 'Offline step complete' }
          return new Response(JSON.stringify({ choices: [{ message, finish_reason: fetches === 2 ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }), { status: 200 })
        } })
      const registry = new ProviderRegistry(); registry.registerProvider(provider)
      const bridge = new ExecutorSingleStepBridge(app.handoffBridge, new ExplicitModelRouter(registry, { executor: model }))
      const result = await bridge.execute(app.request)
      const view = await owner.snapshot()
      assert.equal(view.supervisor, undefined)
      if (change === 'none') {
        // Existing P1-3 conservatively accounts the failed request's whole output remainder.
        // A successful retry therefore exhausts bounded output allowance before tools can start.
        assert.equal(result.code, 'BudgetExceeded'); assert.equal(result.stepExecuted, false)
        assert.equal(fetches, 2); assert.equal(app.calls.read, 0)
        assert.equal(view.executor!.consumed.provider_attempts, 2); assert.equal(view.executor!.consumed.tool_calls, 0)
        assert.deepEqual(view.roleAccountingExceeded.executor, ['output_tokens'])
        assert.deepEqual(view.accountingExceeded, [])
        assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(app.calls.list, 0)
      } else {
        assert.equal(result.stepExecuted, false); assert.equal(fetches, 1); assert.equal(app.calls.read, 0)
        assert.equal(view.executor!.consumed.provider_attempts, 1)
        if (change === 'revoke') {
          assert.equal(statusAtRevocation, 'RUNNING')
          assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT')
        }
        else assert.equal(app.domain.status, change === 'cancel' ? 'CANCELLED' : 'BLOCKED')
      }
      assert.equal(view.reserved.provider_attempts, 0); assert.equal(view.hasEstimatedUsage, true)
    })
  }
  it('Executor re-admission retains the same domain, manager and consumed role ledger', async () => {
    const owner = allocation(); const app = await setup({ taskBudget: owner })
    const result = await app.bridge.execute(app.request); assert.equal(result.stepExecuted, true)
    const before = await owner.snapshot()
    const again = await owner.registry.admit({ ...admission(app), budget_store: new InMemoryBudgetLedgerStore() })
    assert.equal(again.domain, app.domain); assert.equal(again.domain.budget, app.domain.budget)
    assert.deepEqual((await owner.snapshot()).executor, before.executor)
    assert.equal((await app.bridge.execute(app.request)).stepExecuted, true)
    assert.equal(app.calls.read, 1); assert.equal(app.provider.calls().length, 2)
  })
  it('Handoff cannot substitute an enlarged grant or foreign role binding', async () => {
    const owner = allocation(); const app = await setup({ taskBudget: owner }); const opts = admission(app)
    const enlarged = createBudgetGrant({ ...app.child, limits: { ...app.child.limits, max_provider_attempts: 5 },
      root_limits: { ...app.child.root_limits, max_provider_attempts: 9 } })
    await assert.rejects(owner.registry.admit({ ...opts, child_budget_grant: enlarged }), /TASK_BUDGET_ADMISSION_BINDING_MISMATCH/)
    await assert.rejects(owner.registry.admit({ ...opts, supervisor_context: {
      ...app.context, run: { ...app.context.run, session_id: 'foreign-session' } } }), /TASK_BUDGET_ADMISSION_BINDING_MISMATCH/)
    await assert.rejects(owner.registry.admit({ ...opts, handoff: { ...app.candidate.handoff, target_agent_id: 'foreign-executor' } }), /TASK_BUDGET_EXECUTOR_BINDING_MISMATCH/)
    assert.equal(app.calls.read, 0); assert.equal(app.provider.calls().length, 0)
  })
  for (const attempts of [1, 2]) {
    it(`physical retry respects role Attempt=${attempts} without a manual guard`, async () => {
      const owner = allocation({ provider_attempts: attempts }); const app = await requests(owner, { retry: true })
      if (attempts === 1) await assert.rejects(app.run()); else await app.run()
      assert.equal(app.calls(), attempts)
      const view = await owner.snapshot(); const ledger = view.supervisor!
      assert.equal(ledger.consumed.provider_attempts, attempts); assert.equal(ledger.reserved.provider_attempts, 0)
      const request = ledger.reservations.find(record => record.operation.kind === 'MODEL_REQUEST')!
      assert.equal(request.state, 'COMMITTED'); assert.equal(request.actual!.provider_attempts, 1)
      assert.equal(request.accounting_quality, 'ESTIMATED'); assert.equal(view.hasEstimatedUsage, true)
      assert.equal(view.realCostHardCap, 'NOT_SUPPORTED'); assert.equal(view.realDualModelE2E, 'NOT_VERIFIED')
      if (attempts === 2) {
        const retry = ledger.reservations.find(record => record.operation.kind === 'PROVIDER_RETRY')!
        assert.equal(retry.actual!.provider_attempts, 1); assert.equal(retry.state, 'COMMITTED')
        const telemetry = owner.trace.read().find(event => event.event_type === 'MODEL_RESPONDED')!.provider_metadata!
        assert.equal(telemetry.physical_attempts.length, 2)
        assert.equal(new Set(telemetry.physical_attempts.map(item => item.physical_attempt_id)).size, 2)
        assert.deepEqual(telemetry.physical_attempts.map(item => item.budget_reservation_id), [request.reservation_id, retry.reservation_id])
        assert.ok(telemetry.logical_request_id)
      }
    })
  }
  it('authoritative revocation during controlled backoff blocks retry with lifecycle unchanged', async () => {
    let revoked = false
    const owner = allocation({ provider_attempts: 2 })
    const app = await requests(owner, { retry: true, sleep: async () => { revoked = true },
      authorization: () => { if (revoked) throw new Error('TRUSTED_AUTHORIZATION_REVOKED') } })
    await assert.rejects(app.run()); assert.equal(app.calls(), 1)
    assert.equal((await owner.snapshot()).consumed.provider_attempts, 1)
  })
  for (const noUsage of [false, true]) {
    it(`successful request preserves ${noUsage ? 'ESTIMATED' : 'ACTUAL'} usage and releases no sent Attempt`, async () => {
      const owner = allocation(); const app = await requests(owner, { noUsage }); await app.run()
      const view = await owner.snapshot(); const model = view.supervisor!.reservations.find(record => record.operation.kind === 'MODEL_REQUEST')!
      assert.equal(model.accounting_quality, noUsage ? 'ESTIMATED' : 'ACTUAL')
      assert.equal(view.hasEstimatedUsage, noUsage); assert.equal(view.consumed.provider_attempts, 1)
      assert.equal(view.reserved.provider_attempts, 0)
      if (!noUsage) { assert.equal(view.consumed.input_tokens, 3); assert.equal(view.consumed.output_tokens, 4) }
      assert.equal(view.consumed.cost_amount_micros, 0) // no provider pricing; never a claim of free billing
    })
  }
})

describe('Statically allocated actual single-step planning/execution/review/control chain', () => {
  it('planning and review share one Supervisor pool and preserve independent Executor evidence', async () => {
    const owner = allocation({ provider_attempts: 2 }, { provider_attempts: 2, tool_calls: 1 })
    const app = await fullChain({ taskBudget: owner })
    assert.equal(app.review.ok, true); assert.equal(app.supervisorCalls.length, 2)
    assert.deepEqual(app.supervisorCalls.map(call => call.purpose), ['INITIAL_PLAN', 'CHECKPOINT_REVIEW'])
    assert.equal(app.budget, await owner.supervisorBudget())
    const view = await owner.snapshot()
    assert.equal(view.supervisor!.consumed.provider_attempts, 2)
    assert.equal(view.supervisor!.consumed.input_tokens, 60); assert.equal(view.supervisor!.consumed.output_tokens, 80)
    assert.equal(view.executor!.consumed.provider_attempts, 2); assert.equal(view.executor!.consumed.tool_calls, 1)
    assert.deepEqual(view.consumed, addBudgetUsage(view.supervisor!.consumed, view.executor!.consumed))
    assert.deepEqual(view.accountingExceeded, []); assert.equal(view.reserved.provider_attempts, 0)
    assert.equal(app.checkpoint.barrier.active, true); assert.equal(app.checkpoint.decision, undefined)
    const outcome = await app.adoption.adopt(app.request)
    assert.equal(outcome.checkpointApproved, true); assert.equal(app.checkpoint.status, 'APPROVED')
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
    assert.deepEqual((await owner.snapshot()).consumed, view.consumed)
  })
  it('planning exhausts Supervisor pool so review is denied despite unspent Executor allowance', async () => {
    const owner = allocation({ provider_attempts: 1 }, { provider_attempts: 5 })
    const app = await fullChain({ taskBudget: owner })
    assert.equal(app.review.ok, false); assert.equal(app.review.code, 'BudgetExceeded')
    assert.equal(app.review.reviewOpinionProduced, false); assert.equal(app.supervisorCalls.length, 1)
    assert.equal(app.checkpoint.barrier.active, true); assert.equal(app.checkpoint.decision, undefined)
    await blocked(app)
    const view = await owner.snapshot(); assert.equal(view.supervisor!.consumed.provider_attempts, 1)
    assert.equal(view.executor!.consumed.provider_attempts, 2); assert.equal(view.reserved.provider_attempts, 0)
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
  })
})
