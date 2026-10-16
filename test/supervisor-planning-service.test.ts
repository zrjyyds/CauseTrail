import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { SupervisorPlanningService, SupervisorPlanEnvelopeSchema, supervisorPlanningMessages, type SupervisorPlanningInput } from '../src/multi-agent/supervisor-planning-service.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore,
  ProviderRegistry, RuntimeContextFactory, TraceCollector, createBudgetGrant, createBudgetUsage,
  createEnvironmentCredentialResolver, createModelCapability, createOpenAIResponsesProvider,
  createProviderConfiguration } from '../src/runtime/index.js'

const model = { provider_id: 'supervisor-responses', model_id: 'gpt-6.1-sol', model_version: 'offline' }
type Envelope = { binding: Record<string, unknown>; plan: Record<string, any>; stepResources: { stepId: string; resourceIds: string[] }[] }
type Options = { mutate?: (envelope: Envelope) => void; text?: string; status?: string;
  missingCredential?: boolean; missingProvider?: boolean; missingRoute?: boolean;
  noBudget?: boolean; exhausted?: boolean; toolCall?: boolean; httpStatus?: number; usage?: unknown }

async function setup(options: Options = {}) {
  const context = new RuntimeContextFactory({ namespace: 'planning-offline' }).create({
    task_id: 'task-plan', run_id: 'run-plan', session_id: 'session-plan', agent_id: 'agent-plan', agent_role: 'supervisor',
  })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: options.exhausted ? 0 : 2, max_tool_calls: 0,
    max_input_tokens: 20000, max_output_tokens: 4000, max_provider_attempts: 2,
    max_agent_attempts: 1, max_revisions: 0 }
  const grant = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
    grant_id: 'grant-plan', root_grant_id: 'root-plan', allocation_sequence: 0,
    task_id: context.run.task_id, run_id: context.run.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
    issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: '2026-10-14T00:00:00Z',
    allocated_before: createBudgetUsage(), root_limits: limits, limits })
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: grant })
  const registry = new ProviderRegistry()
  const calls: { url: string; body: Record<string, any> }[] = []
  const provider = createOpenAIResponsesProvider(createProviderConfiguration({
    provider_id: model.provider_id, type: 'openai-responses', base_url: 'https://yunbay.xyz/v1',
    auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({
      chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
    options: { max_retries: 0, max_output_tokens: 2000 },
  }), {
    credentialResolver: createEnvironmentCredentialResolver(options.missingCredential ? {} : {
      MINICODE_SUPERVISOR_API_KEY: 'PLANNING_OFFLINE_SENTINEL',
    }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body))
      calls.push({ url: String(url), body })
      const prompt = body.input.find((item: { role: string }) => item.role === 'user')
      const content = typeof prompt.content === 'string' ? prompt.content : prompt.content[0].text
      const contract = JSON.parse(content)
      const envelope: Envelope = { binding: contract.binding, plan: {
        schemaVersion: '1.0', planId: 'plan-offline', objective: contract.task.objective,
        assumptions: [], constraints: contract.task.requiredConstraints,
        successCriteria: contract.task.acceptanceBaseline,
        steps: [{ id: 'A', title: 'Read approved file', description: 'Inspect the file', dependsOn: [],
          allowedTools: ['read_file'], expectedInputs: ['file:source'], expectedOutputs: ['summary'],
          successCriteria: [{ id: 'read', type: 'file_exists', target: 'src/example.ts' }],
          maxAttempts: 1, optional: false }], createdAt: '2026-10-14T00:00:00Z', revision: 1,
      }, stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }] }
      options.mutate?.(envelope)
      return new Response(JSON.stringify({ status: options.status ?? 'completed',
        output: options.toolCall ? [{ type: 'function_call', name: 'shell', call_id: 'unexpected', arguments: '{}' }] : [
          { type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: options.text ?? JSON.stringify(envelope) }] }],
        usage: options.usage ?? { input_tokens: 30, output_tokens: 40, total_tokens: 70 },
      }), { status: options.httpStatus ?? 200, headers: { 'content-type': 'application/json', 'x-request-id': 'planning-offline-request' } })
    },
  })
  if (!options.missingProvider) registry.registerProvider(provider)
  const router = new ExplicitModelRouter(registry, options.missingRoute ? {} : { supervisor: model })
  const runtime = new AgentRuntime(context, undefined, trace, options.noBudget ? undefined : budget, router)
  const input: SupervisorPlanningInput = {
    objective: 'Inspect the approved source without modifying it', requiredConstraints: ['No writes'],
    authorizedTools: ['read_file'], authorizedResources: [{ id: 'file:source', target: 'src/example.ts' }],
    acceptanceBaseline: [{ id: 'required', type: 'file_exists', target: 'src/example.ts' }],
    baselineRevision: 1, identity: runtime.invocationIdentity,
    callBudget: { grantId: grant.grant_id, grantDigest: (await budget.getLedgerSnapshot()).grant_digest },
    maxSteps: 2, maxStepAttempts: 1,
  }
  return { service: new SupervisorPlanningService(runtime), input, runtime, trace, budget, calls }
}

function ackStep() {
  return { id: 'ack', title: 'Acknowledge', description: 'ACK', dependsOn: [], allowedTools: ['none'],
    expectedInputs: [], expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }
}
async function setupAck(mutate?: Options['mutate']) {
  const app = await setup({ mutate: e => {
    e.plan.steps = [ackStep()]; e.stepResources = [{ stepId: 'ack', resourceIds: [] }]; mutate?.(e)
  } })
  Object.assign(app.input, { objective: 'Propose one text-only acknowledgement step; do not execute it',
    requiredConstraints: ['No tools, file access, delegation, execution or additional requests'],
    authorizedTools: [], authorizedResources: [], acceptanceBaseline: [{ id: 'ack', type: 'text_contains', expected: 'ACK' }],
    maxSteps: 1, maxStepAttempts: 1 })
  return app
}
function promptSections(system: string): Record<string, any> {
  return Object.assign({}, ...system.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)))
}

describe('Supervisor structured planning Runtime offline bridge', () => {
  it('routes one tool-free Responses request through Runtime and returns a frozen, bound proposal', async () => {
    const app = await setup()
    const result = await app.service.createPlan(app.input)
    assert.ok(result.ok)
    assert.equal(app.calls.length, 1)
    assert.equal(app.calls[0].url, 'https://yunbay.xyz/v1/responses')
    assert.equal(app.calls[0].body.model, model.model_id)
    assert.ok(!app.calls[0].body.tools || app.calls[0].body.tools.length === 0)
    assert.equal(result.plan.objective, app.input.objective)
    assert.deepEqual(result.plan.successCriteria, app.input.acceptanceBaseline)
    assert.deepEqual(result.plan.constraints, app.input.requiredConstraints)
    assert.equal(result.executionAuthorized, false)
    assert.equal(result.semanticReview, 'PENDING_REVIEW')
    assert.equal(result.evidence.validation, 'PASSED')
    assert.equal(result.evidence.purpose, 'INITIAL_PLAN')
    assert.equal(result.binding.baselineDigest, sha256Canonical({ objective: app.input.objective,
      constraints: app.input.requiredConstraints, acceptance: app.input.acceptanceBaseline, revision: 1 }))
    assert.ok(Object.isFrozen(result.plan.steps[0].successCriteria))
    const response = app.trace.read().find(event => event.event_type === 'MODEL_RESPONDED')!
    assert.equal(response.agent_role, 'supervisor')
    assert.deepEqual(response.provider_model_identity, model)
    for (const field of ['task_id', 'run_id', 'session_id', 'agent_id'] as const) {
      assert.equal(response[field], app.input.identity[field])
    }
    assert.equal(response.provider_metadata?.finish_reason, 'completed')
    assert.equal(response.provider_metadata?.physical_attempts.length, 1)
    assert.match(response.provider_metadata!.logical_request_id, /^logical-/)
    assert.ok(result.evidence.traceEventIds.includes(response.event_id))
    const validation = app.trace.read().find(event => event.event_type === 'VALIDATION_COMPLETED')!
    assert.equal(validation.status, 'SUCCEEDED')
    assert.equal(validation.validation_id, result.evidence.validationId)
    assert.equal(app.trace.health().incomplete, false)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations.length, 1)
    assert.equal(ledger.reservations[0].state, 'COMMITTED')
    assert.equal(ledger.reservations[0].accounting_quality, 'ACTUAL')
    assert.deepEqual(result.evidence.reservationIds, [ledger.reservations[0].reservation_id])
    assert.equal(ledger.consumed.input_tokens, 30)
    assert.equal(ledger.consumed.output_tokens, 40)
    assert.equal(ledger.consumed.tool_calls, 0)
    assert.deepEqual(ledger.reserved, createBudgetUsage())
    assert.ok(!app.trace.export().includes('PLANNING_OFFLINE_SENTINEL'))
  })

  const rejectedPlans: [string, (envelope: Envelope) => void, string][] = [
    ['unknown tool', e => { e.plan.steps[0].allowedTools = ['shell'] }, 'PLAN_UNKNOWN_TOOL'],
    ['forbidden tool', e => { e.plan.steps[0].allowedTools = ['web_fetch'] }, 'PLAN_FORBIDDEN_TOOL'],
    ['cycle', e => { e.plan.steps[0].dependsOn = ['A'] }, 'PLAN_DEPENDENCY_CYCLE'],
    ['too many steps', e => { e.plan.steps.push({ ...e.plan.steps[0], id: 'B' }, { ...e.plan.steps[0], id: 'C' }) }, 'PLAN_TOO_MANY_STEPS'],
    ['missing binding', e => { delete (e as any).binding }, 'INVALID_PLAN_ENVELOPE'],
    ['tampered binding', e => { e.binding.baselineDigest = '0'.repeat(64) }, 'BASELINE_BINDING_MISMATCH'],
    ['altered objective', e => { e.plan.objective = 'different goal' }, 'BASELINE_BINDING_MISMATCH'],
    ['removed constraint', e => { e.plan.constraints = [] }, 'BASELINE_BINDING_MISMATCH'],
    ['weakened acceptance', e => { e.plan.successCriteria = [] }, 'BASELINE_BINDING_MISMATCH'],
    ['budget escalation', e => { e.binding.grantId = 'larger-grant' }, 'BASELINE_BINDING_MISMATCH'],
    ['extra budget field', e => { e.plan.budget = { max_turns: 999 } }, 'INVALID_PLAN_ENVELOPE'],
    ['resource escalation', e => { e.stepResources[0].resourceIds = ['file:unapproved'] }, 'RESOURCE_SCOPE_MISMATCH'],
    ['resource target escalation', e => { e.plan.steps[0].successCriteria[0].target = '../private' }, 'RESOURCE_TARGET_MISMATCH'],
    ['missing resource claims', e => { e.stepResources = [] }, 'RESOURCE_SCOPE_MISMATCH'],
    ['attempt escalation', e => { e.plan.steps[0].maxAttempts = 2 }, 'STEP_ATTEMPT_LIMIT_EXCEEDED'],
    ['malformed step', e => { delete e.plan.steps[0].optional }, 'INVALID_PLAN_ENVELOPE'],
  ]
  for (const [name, mutate, code] of rejectedPlans) {
    it(`fails closed on ${name}, without fallback or retry`, async () => {
      const app = await setup({ mutate })
      const result = await app.service.createPlan(app.input)
      assert.ok(!result.ok)
      assert.equal(result.code, code)
      assert.equal(app.calls.length, 1)
      const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.reservations[0].state, 'COMMITTED')
      assert.equal(ledger.reservations[0].accounting_quality, 'ACTUAL')
      assert.deepEqual(ledger.reserved, createBudgetUsage())
    })
  }
  for (const [name, options] of [
    ['incomplete', { status: 'incomplete' }], ['failed', { status: 'failed' }],
    ['empty', { text: '' }], ['illegal JSON', { text: '{broken' }],
    ['invalid plan', { text: '{}' }], ['tool call', { toolCall: true }],
    ['HTTP error', { httpStatus: 400 }],
  ] as [string, Options][]) {
    it(`rejects ${name} responses and settles the single request`, async () => {
      const app = await setup(options)
      const result = await app.service.createPlan(app.input)
      assert.ok(!result.ok)
      assert.equal(app.calls.length, 1)
      assert.equal(app.trace.read().filter(e => e.event_type === 'TOOL_CALLED').length, 0)
      const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.reservations[0].state, 'COMMITTED')
      assert.deepEqual(ledger.reserved, createBudgetUsage())
    })
  }
  for (const [name, options] of [
    ['missing provider', { missingProvider: true }], ['missing role route', { missingRoute: true }],
    ['missing credential', { missingCredential: true }], ['budget exhausted', { exhausted: true }],
    ['no budget manager', { noBudget: true }],
  ] as [string, Options][]) {
    it(`does not send a request with ${name}`, async () => {
      const app = await setup(options)
      const result = await app.service.createPlan(app.input)
      assert.ok(!result.ok)
      assert.equal(app.calls.length, 0)
      assert.deepEqual((await app.budget.getLedgerSnapshot()).reserved, createBudgetUsage())
    })
  }
  it('rejects caller identity and grant mismatch before dispatch', async () => {
    const app = await setup()
    const result = await app.service.createPlan({ ...app.input, identity: { ...app.input.identity, task_id: 'other-task' } })
    assert.ok(!result.ok)
    assert.equal(result.code, 'IDENTITY_MISMATCH')
    const wrongGrant = await app.service.createPlan({ ...app.input, callBudget: { ...app.input.callBudget, grantId: 'wrong' } })
    assert.ok(!wrongGrant.ok)
    assert.equal(wrongGrant.code, 'BUDGET_GRANT_MISMATCH')
    assert.equal(app.calls.length, 0)
  })
  it('keeps incomplete usage estimated instead of inventing actual tokens', async () => {
    const app = await setup({ usage: { input_tokens: 30 } })
    assert.ok((await app.service.createPlan(app.input)).ok)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations[0].accounting_quality, 'ESTIMATED')
    assert.equal(app.trace.read().find(e => e.event_type === 'MODEL_RESPONDED')?.provider_metadata?.usage, undefined)
  })
  it('snapshots the control baseline before awaiting the model', async () => {
    const app = await setup()
    const original = structuredClone(app.input)
    const pending = app.service.createPlan(app.input)
    app.input.objective = 'Changed during the request'
    app.input.requiredConstraints.splice(0)
    app.input.acceptanceBaseline.splice(0)
    const result = await pending
    assert.ok(result.ok)
    assert.equal(result.plan.objective, original.objective)
    assert.deepEqual(result.plan.constraints, original.requiredConstraints)
    assert.deepEqual(result.plan.successCriteria, original.acceptanceBaseline)
  })
  it('rejects overlapping requests on the same service instead of mixing evidence', async () => {
    const app = await setup()
    const pending = app.service.createPlan(app.input)
    const overlap = await app.service.createPlan(app.input)
    assert.ok(!overlap.ok)
    assert.equal(overlap.code, 'PLANNING_ALREADY_IN_PROGRESS')
    assert.ok((await pending).ok)
    assert.equal(app.calls.length, 1)
  })
  it('rejects a non-Supervisor Runtime before dispatch', async () => {
    const app = await setup()
    const executorContext = new RuntimeContextFactory({ namespace: 'wrong-role' }).create({
      task_id: 'other', session_id: 'other-session', agent_role: 'executor' })
    const service = new SupervisorPlanningService(new AgentRuntime(executorContext))
    const result = await service.createPlan(app.input)
    assert.ok(!result.ok)
    assert.equal(result.code, 'SUPERVISOR_ROLE_REQUIRED')
    assert.equal(app.calls.length, 0)
  })
  it('preserves diagnosed PlanValidator rejection in validation trace', async () => {
    const app = await setup({ mutate: e => { e.plan.steps[0].dependsOn = ['A'] } })
    const result = await app.service.createPlan(app.input)
    assert.ok(!result.ok)
    assert.equal(result.code, 'PLAN_DEPENDENCY_CYCLE')
    const validation = app.trace.read().find(e => e.event_type === 'VALIDATION_COMPLETED')!
    assert.equal(validation.status, 'FAILED')
    assert.equal(validation.validation_id, result.evidence.validationId)
    assert.equal(result.evidence.validation, 'REJECTED')
  })
  it('does not attribute prior reservations to a rejected input or a later plan', async () => {
    const app = await setup()
    const first = await app.service.createPlan(app.input)
    assert.ok(first.ok)
    const invalid = await app.service.createPlan({ ...app.input, objective: '' })
    assert.ok(!invalid.ok)
    assert.deepEqual(invalid.evidence.reservationIds, [])
    const second = await app.service.createPlan(app.input)
    assert.ok(second.ok)
    assert.equal(second.evidence.reservationIds.length, 1)
    assert.notEqual(second.evidence.reservationIds[0], first.evidence.reservationIds[0])
  })
})


it('contract: the model sees the authoritative complete Envelope syntax and Runtime-only limits', async () => {
  const app = await setup(), result = await app.service.createPlan(app.input)
  assert.ok(result.ok)
  const system = app.calls[0].body.input[0].content as string
  const schema = JSON.parse(system.split('\n').at(-1)!).envelopeSchema
  assert.deepEqual(schema as unknown, z.toJSONSchema(SupervisorPlanEnvelopeSchema, { io: 'input' }))
  assert.equal(system.includes('taskPlanSchema'), false)
  assert.match(system, /syntax only/); assert.match(system, /maximum 40/)
  assert.deepEqual(schema.required, ['binding', 'plan', 'stepResources'])
  const binding = schema.properties.binding, plan = schema.properties.plan, step = plan.properties.steps.items
  assert.deepEqual(binding.required, ['identity', 'baselineRevision', 'baselineDigest', 'authorityDigest', 'grantId', 'grantDigest'])
  assert.deepEqual(binding.properties.identity.required, ['task_id', 'run_id', 'session_id', 'agent_id'])
  assert.deepEqual(plan.required, ['schemaVersion', 'planId', 'objective', 'assumptions', 'constraints', 'successCriteria', 'steps', 'createdAt', 'revision'])
  assert.deepEqual(step.required, ['id', 'title', 'description', 'dependsOn', 'allowedTools', 'expectedInputs', 'expectedOutputs', 'successCriteria', 'maxAttempts', 'optional'])
  for (const object of [schema, binding, binding.properties.identity, plan, step, schema.properties.stepResources.items, plan.properties.successCriteria.items]) {
    assert.equal(object.additionalProperties, false)
  }
  assert.equal(plan.properties.schemaVersion.const, '1.0'); assert.equal(plan.properties.createdAt.format, 'date-time')
  assert.equal(plan.properties.revision.type, 'integer'); assert.equal(plan.properties.revision.minimum, 0)
  assert.equal(plan.properties.planId.minLength, 1); assert.equal(plan.properties.planId.maxLength, 8192)
  assert.equal(plan.properties.steps.minItems, 1); assert.equal(plan.properties.steps.maxItems, 10)
  assert.equal(step.properties.dependsOn.maxItems, 5); assert.equal(step.properties.allowedTools.minItems, 1)
  assert.equal(step.properties.allowedTools.maxItems, 64); assert.equal(step.properties.optional.type, 'boolean')
  assert.equal(step.properties.parallelizable.type, 'boolean'); assert.ok(!step.required.includes('parallelizable'))
  assert.equal(step.properties.maxAttempts.minimum, 1); assert.equal(step.properties.maxAttempts.maximum, 5)
  assert.equal(step.properties.successCriteria.maxItems, 10)
  assert.equal(schema.properties.stepResources.maxItems, 10)
  assert.equal(schema.properties.stepResources.items.properties.resourceIds.maxItems, 64)
  const criterion = plan.properties.successCriteria.items
  assert.deepEqual(criterion.required, ['id', 'type'])
  assert.deepEqual(criterion.properties.type.enum, ['file_exists', 'file_not_exists', 'text_contains', 'text_not_contains',
    'tool_called', 'tool_not_called', 'exit_code', 'trace_event_exists', 'artifact_exists', 'json_path_equals', 'custom_evaluator'])
  assert.deepEqual(criterion.properties.expected, {})
  assert.equal(binding.properties.baselineDigest.pattern, '^[a-f0-9]{64}$')
  assert.equal(binding.properties.grantDigest.pattern, binding.properties.baselineDigest.pattern)
})

for (const [name, mutate, accepted] of [
  ['lower values', (e: Envelope) => { e.plan.planId = 'x'; e.plan.revision = 0; e.plan.steps[0].maxAttempts = 1 }, true],
  ['upper values', (e: Envelope) => { e.plan.planId = 'x'.repeat(8192); e.plan.assumptions = Array(64).fill('x'); e.plan.steps[0].maxAttempts = 5; e.plan.steps = Array.from({ length: 10 }, (_, i) => ({ ...e.plan.steps[0], id: String(i) })) }, true],
  ['empty string', (e: Envelope) => { e.plan.planId = '' }, false],
  ['oversized string', (e: Envelope) => { e.plan.planId = 'x'.repeat(8193) }, false],
  ['array overflow', (e: Envelope) => { e.plan.constraints = Array(65).fill('x') }, false],
  ['step overflow', (e: Envelope) => { e.plan.steps = Array(11).fill(e.plan.steps[0]) }, false],
  ['unicode', (e: Envelope) => { e.plan.assumptions = ['离线 🧪']; e.plan.createdAt = '2026-10-16T00:00:00Z' }, true],
] as const) it('contract: schema boundary ' + name + ' is unchanged', async () => {
  let captured!: Envelope
  const app = await setup({ mutate: e => { captured = structuredClone(e); mutate(captured) } })
  await app.service.createPlan(app.input)
  assert.equal(SupervisorPlanEnvelopeSchema.safeParse(captured).success, accepted)
})

it('contract: parsing failures expose only a fixed cause and retain existing PARSE evidence', async () => {
  for (const [text, cause] of [['ACK', 'MODEL_JSON_INVALID'], ['{}', 'ENVELOPE_SCHEMA_INVALID']] as const) {
    const app = await setup({ text }), result = await app.service.createPlan(app.input)
    assert.ok(!result.ok); assert.equal(result.stage, 'PARSE'); assert.equal(result.code, 'INVALID_PLAN_ENVELOPE')
    assert.equal(result.planParseCause, cause); assert.equal(result.evidence.validation, 'NOT_RUN')
    assert.equal(app.calls.length, 1); assert.equal((await app.budget.getLedgerSnapshot()).reservations[0].state, 'COMMITTED')
    assert.ok(Object.isFrozen(result)); assert.ok(!JSON.stringify(result).includes('PLANNING_OFFLINE_SENTINEL'))
  }
})

for (const nesting of [35, 36]) it('contract: TaskPlan depth boundary with nesting ' + nesting, async () => {
  const app = await setup({ mutate: e => {
    let expected: unknown = null
    for (let i = 0; i < nesting; i++) expected = { child: expected }
    e.plan.steps[0].successCriteria = [{ id: 'depth', type: 'custom_evaluator', expected }]
  } })
  const result = await app.service.createPlan(app.input)
  if (nesting === 35) assert.ok(result.ok)
  else {
    assert.ok(!result.ok); assert.equal(result.code, 'INVALID_PLAN_ENVELOPE')
    assert.equal(result.stage, 'PARSE'); assert.equal(result.planParseCause, 'TASKPLAN_PARSE_INVALID')
  }
  assert.equal(app.calls.length, 1)
})

for (const duplicate of ['resource', 'criterion'] as const) it('contract: duplicate input ' + duplicate + ' IDs fail before a model request', async () => {
  const app = await setup(), input = structuredClone(app.input)
  if (duplicate === 'resource') input.authorizedResources.push(input.authorizedResources[0])
  else input.acceptanceBaseline.push(input.acceptanceBaseline[0])
  const result = await app.service.createPlan(input)
  assert.ok(!result.ok); assert.equal(result.stage, 'INPUT'); assert.equal(result.code, 'DUPLICATE_CONTRACT_ID')
  assert.equal(result.planParseCause, undefined); assert.equal(app.calls.length, 0)
})

it('contract: redundant authorized IDs within one resource claim retain existing acceptance', async () => {
  const app = await setup({ mutate: e => { e.stepResources[0].resourceIds = ['file:source', 'file:source'] } })
  const result = await app.service.createPlan(app.input)
  assert.ok(result.ok); assert.equal(result.executionAuthorized, false); assert.equal(app.calls.length, 1)
})

it('semantic contract: the ACK example is independently accepted with an unchanged global baseline', async () => {
  const app = await setupAck(e => {
    const { ackExample } = promptSections(app.calls[0].body.input[0].content)
    assert.deepEqual(ackExample.step, ackStep())
    e.plan.steps = [ackExample.step]; e.stepResources = ackExample.stepResources
  })
  const result = await app.service.createPlan(app.input)
  assert.ok(result.ok); assert.equal(result.executionAuthorized, false); assert.equal(result.semanticReview, 'PENDING_REVIEW')
  assert.deepEqual(result.plan.successCriteria, [{ id: 'ack', type: 'text_contains', expected: 'ACK' }])
  assert.deepEqual(result.plan.steps, [ackStep()]); assert.deepEqual(result.stepResources, [{ stepId: 'ack', resourceIds: [] }])
  const contract = JSON.parse(app.calls[0].body.input[1].content)
  assert.deepEqual(result.binding, contract.binding); assert.equal(app.calls.length, 1)
})

const ackSemanticFaults: [string, NonNullable<Options['mutate']>, string][] = [
  ['global criterion copied into step', e => { e.plan.steps[0].successCriteria = structuredClone(e.plan.successCriteria) }, 'RESOURCE_TARGET_MISMATCH'],
  ...['file_exists', 'file_not_exists', 'text_contains', 'text_not_contains'].map(type => [
    type + ' with an invented target', (e: Envelope) => { e.plan.steps[0].successCriteria = [{ id: 'c', type, target: 'ACK', expected: 'ACK' }] },
    'RESOURCE_TARGET_MISMATCH',
  ] as [string, NonNullable<Options['mutate']>, string]),
  ['missing claim', e => { e.stepResources = [] }, 'RESOURCE_SCOPE_MISMATCH'],
  ['invented resource', e => { e.stepResources[0].resourceIds = ['file:invented'] }, 'RESOURCE_SCOPE_MISMATCH'],
]
for (const [name, mutate, code] of ackSemanticFaults) it('semantic ACK rejection: ' + name, async () => {
  const app = await setupAck(mutate), result = await app.service.createPlan(app.input)
  assert.ok(!result.ok); assert.equal(result.code, code); assert.equal(result.stage, 'BINDING')
  assert.equal(result.planParseCause, undefined); assert.equal(app.calls.length, 1)
  const ledger = await app.budget.getLedgerSnapshot()
  assert.equal(ledger.reservations[0].state, 'COMMITTED'); assert.deepEqual(ledger.reserved, createBudgetUsage())
})

for (const target of ['src/example.ts', './src/example.ts', 'src\\example.ts', 'SRC/example.ts', 'file:source']) {
  it('semantic resource target uses exact strings: ' + target, async () => {
    const app = await setup({ mutate: e => { e.plan.steps[0].successCriteria[0].target = target } })
    const result = await app.service.createPlan(app.input)
    if (target === 'src/example.ts') { assert.ok(result.ok); assert.equal(result.executionAuthorized, false) }
    else { assert.ok(!result.ok); assert.equal(result.stage, 'BINDING'); assert.equal(result.code, 'RESOURCE_TARGET_MISMATCH') }
  })
}
for (const type of ['file_exists', 'file_not_exists', 'text_contains', 'text_not_contains']) {
  it('semantic contract: claimed exact target permits ' + type + ' for resource-bearing tasks', async () => {
    const app = await setup({ mutate: e => { e.plan.steps[0].successCriteria[0].type = type } })
    assert.ok((await app.service.createPlan(app.input)).ok)
    const sections = promptSections(app.calls[0].body.input[0].content)
    assert.equal(sections.ackExample, undefined)
    assert.ok(sections.semanticRules.stepCriteria.resourceTargetTypes.includes(type))
  })
}
for (const [name, mutate, code] of [
  ['authorized but unclaimed target', (e: Envelope) => { e.stepResources[0].resourceIds = [] }, 'RESOURCE_TARGET_MISMATCH'],
  ['claim for another step', (e: Envelope) => { e.stepResources[0].stepId = 'missing' }, 'RESOURCE_SCOPE_MISMATCH'],
  ['missing dependency', (e: Envelope) => { e.plan.steps[0].dependsOn = ['missing'] }, 'PLAN_UNKNOWN_DEPENDENCY'],
] as const) it('semantic resource/dependency boundary: ' + name, async () => {
  const app = await setup({ mutate }), result = await app.service.createPlan(app.input)
  assert.ok(!result.ok); assert.equal(result.code, code)
})

const semanticPriorities: [string, NonNullable<Options['mutate']>, string, string][] = [
  ['binding before target', e => { e.binding.grantId = 'wrong'; e.plan.steps[0].successCriteria[0].target = 'wrong' }, 'BASELINE_BINDING_MISMATCH', 'BINDING'],
  ['scope before target', e => { e.stepResources[0].resourceIds = ['wrong']; e.plan.steps[0].successCriteria[0].target = 'wrong' }, 'RESOURCE_SCOPE_MISMATCH', 'BINDING'],
  ['attempts before scope', e => { e.plan.steps[0].maxAttempts = 2; e.stepResources[0].resourceIds = ['wrong'] }, 'STEP_ATTEMPT_LIMIT_EXCEEDED', 'BINDING'],
  ['tools before binding', e => { e.plan.steps[0].allowedTools = ['shell']; e.binding.grantId = 'wrong' }, 'PLAN_UNKNOWN_TOOL', 'VALIDATION'],
  ['schema before semantics', e => { delete e.plan.steps[0].optional; e.binding.grantId = 'wrong' }, 'INVALID_PLAN_ENVELOPE', 'PARSE'],
]
for (const [name, mutate, code, stage] of semanticPriorities) it('semantic error precedence: ' + name, async () => {
  const app = await setup({ mutate }), result = await app.service.createPlan(app.input)
  assert.ok(!result.ok); assert.equal(result.code, code); assert.equal(result.stage, stage)
  assert.equal(result.planParseCause, stage === 'PARSE' ? 'ENVELOPE_SCHEMA_INVALID' : undefined)
  assert.equal(app.calls.length, 1)
})

for (const field of ['constraints', 'successCriteria'] as const) it('semantic exact copy includes array order: ' + field, async () => {
  const app = await setup({ mutate: e => { e.plan[field].reverse() } })
  if (field === 'constraints') app.input.requiredConstraints.push('No delegation')
  else app.input.acceptanceBaseline.push({ id: 'second', type: 'custom_evaluator' })
  const result = await app.service.createPlan(app.input)
  assert.ok(!result.ok); assert.equal(result.code, 'BASELINE_BINDING_MISMATCH')
})

it('semantic contract: structured instructions preserve mappings and distinguish global and step rules', async () => {
  const app = await setupAck(); assert.ok((await app.service.createPlan(app.input)).ok)
  const system = app.calls[0].body.input[0].content as string, { semanticRules: rules, ackExample, envelopeSchema } = promptSections(system)
  assert.deepEqual(rules.copyExactly, { binding: 'binding', 'plan.objective': 'task.objective',
    'plan.constraints': 'task.requiredConstraints', 'plan.successCriteria': 'task.acceptanceBaseline' })
  assert.equal(rules.stepCriteria.copyGlobalAutomatically, false); assert.equal(rules.stepCriteria.emptyAllowed, true)
  assert.deepEqual(rules.stepCriteria.resourceTargetTypes, ['file_exists', 'file_not_exists', 'text_contains', 'text_not_contains'])
  assert.match(rules.stepCriteria.target, /THIS step/); assert.match(rules.stepCriteria.target, /authorizedResources\[\]\.target/)
  assert.match(rules.stepCriteria.comparison, /Exact string equality/); assert.match(rules.stepCriteria.noClaimedResources, /Do not.*invent/)
  assert.match(rules.arrayEquality, /order, count and contents/)
  assert.deepEqual(rules.limits, { steps: 'task.maxSteps', attemptsPerStep: 'task.maxStepAttempts', planDepth: 40 })
  assert.match(rules.dependencies, /no cycles/); assert.match(rules.authority, /not execution authorization/)
  assert.match(rules.authority, /semantic review/); assert.match(system, /instructions, not extra output fields/)
  assert.deepEqual(envelopeSchema, z.toJSONSchema(SupervisorPlanEnvelopeSchema, { io: 'input' }))
  assert.equal(system.split('"envelopeSchema":').length, 2)
  assert.ok(!JSON.stringify({ rules, ackExample }).includes('grant-plan'))
  assert.ok(!JSON.stringify({ rules, ackExample }).includes('session-plan'))
})

const nonAckContexts: [string, (input: SupervisorPlanningInput) => void][] = [
  ['objective', i => { i.objective = 'Summarize approved input' }],
  ['constraint', i => { i.requiredConstraints = ['No writes'] }],
  ['extra constraint', i => { i.requiredConstraints.push('Other restriction') }],
  ['tool', i => { i.authorizedTools = ['read_file'] }],
  ['resource', i => { i.authorizedResources = [{ id: 'f', target: 'f' }] }],
  ['steps', i => { i.maxSteps = 2 }], ['attempts', i => { i.maxStepAttempts = 2 }],
  ['criterion id', i => { i.acceptanceBaseline[0].id = 'other' }],
  ['criterion type', i => { i.acceptanceBaseline[0].type = 'custom_evaluator' }],
  ['criterion target', i => { i.acceptanceBaseline[0].target = 'ACK' }],
  ['criterion expected', i => { i.acceptanceBaseline[0].expected = 'OTHER' }],
  ['extra criterion', i => { i.acceptanceBaseline.push({ id: 'other', type: 'custom_evaluator' }) }],
]
for (const [name, mutate] of nonAckContexts) it('semantic ACK example is absent for different ' + name, async () => {
  const app = await setupAck(); assert.ok((await app.service.createPlan(app.input)).ok)
  const contract = JSON.parse(app.calls[0].body.input[1].content), input = structuredClone(app.input)
  mutate(input)
  const system = supervisorPlanningMessages(input, contract.binding)[0]
  assert.ok(system.role === 'system'); assert.equal(promptSections(system.content).ackExample, undefined)
})

for (const tool of ['web_fetch', 'web_search', 'delete_everything']) it('semantic forbidden tool remains rejected even if registered: ' + tool, async () => {
  const app = await setup({ mutate: e => { e.plan.steps[0].allowedTools = [tool] } })
  app.input.authorizedTools.push(tool)
  const result = await app.service.createPlan(app.input)
  assert.ok(!result.ok); assert.equal(result.code, 'PLAN_FORBIDDEN_TOOL')
  const rules = promptSections(app.calls[0].body.input[0].content).semanticRules
  assert.ok(rules.tools.forbidden.includes(tool))
})

it('semantic review remains required for free prose and other Criterion types without targets', async () => {
  const app = await setupAck(e => {
    e.plan.steps[0].description = 'A different objective described in free prose'
    e.plan.steps[0].successCriteria = [{ id: 'custom', type: 'custom_evaluator' }]
  })
  const result = await app.service.createPlan(app.input)
  assert.ok(result.ok); assert.equal(result.semanticReview, 'PENDING_REVIEW'); assert.equal(result.executionAuthorized, false)
})

// JSON Schema counts code points; Zod string bounds count UTF-16 code units. Keep Runtime authoritative.
for (const variant of ['boundary', 'overflow', 'binding', 'resource'] as const) it('P3 boundary: non-BMP Unicode ' + variant, async () => {
  const count = variant === 'overflow' ? 4097 : 4096
  let captured!: Envelope
  const app = await setup({ mutate: e => {
    e.plan.planId = String.fromCodePoint(0x1f9ea).repeat(count)
    if (variant === 'binding') e.binding.grantId = 'unapproved'
    if (variant === 'resource') e.stepResources[0].resourceIds = ['unapproved']
    captured = structuredClone(e)
  } })
  const result = await app.service.createPlan(app.input)
  const schema = JSON.parse(app.calls[0].body.input[0].content.split('\n').at(-1)!).envelopeSchema
  assert.equal(schema.properties.plan.properties.planId.maxLength, 8192)
  assert.equal(Array.from(captured.plan.planId as string).length, count)
  assert.equal((captured.plan.planId as string).length, count * 2)
  assert.ok(count <= schema.properties.plan.properties.planId.maxLength)
  assert.equal(SupervisorPlanEnvelopeSchema.safeParse(captured).success, variant !== 'overflow')
  if (variant === 'boundary') { assert.ok(result.ok); assert.equal(result.executionAuthorized, false) }
  else {
    assert.ok(!result.ok)
    assert.equal(result.code, variant === 'overflow' ? 'INVALID_PLAN_ENVELOPE' : variant === 'binding' ? 'BASELINE_BINDING_MISMATCH' : 'RESOURCE_SCOPE_MISMATCH')
    assert.equal(result.stage, variant === 'overflow' ? 'PARSE' : 'BINDING')
    assert.equal(result.planParseCause, variant === 'overflow' ? 'ENVELOPE_SCHEMA_INVALID' : undefined)
  }
  assert.equal(app.calls.length, 1)
  assert.equal((await app.budget.getLedgerSnapshot()).reservations[0].state, 'COMMITTED')
})
