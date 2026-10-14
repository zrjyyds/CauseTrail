import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, rm, realpath, symlink, rename } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createReviewIdempotencyKey, INTEGRATION_SCHEMA_VERSION, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { runStagedReadonlyE2E, createOfflineProtocolTransport, readonlyStageAllocation,
  type OfflineProtocolRequest, type ReadonlyE2EStage, type ReadonlyE2EInput, type OfflineReadonlyControl } from '../src/multi-agent/staged-readonly-e2e-runner.js'
import type { TrustedHumanConfirmation } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { trustedLookup } from './trusted-authorization-fixture.js'
import { SupervisorSemanticReviewService } from '../src/multi-agent/supervisor-semantic-review-service.js'
import { SemanticReviewControlAdoptionBridge } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { getSingleStepCheckpoint } from '../src/multi-agent/executor-single-step-bridge.js'
import { PinnedReadonlyInput } from '../src/multi-agent/pinned-readonly-input.js'
import type { TrustedAuthorizationLookup } from '../src/multi-agent/trusted-authorization-lookup.js'
import type { ExecutionDomain } from '../src/runtime/execution-domain/index.js'
import type { TestContext } from 'node:test'

const digest = (content: string | Uint8Array) => createHash('sha256').update(content).digest('hex')
type Json = Record<string, any>
function json(data: unknown, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'x-request-id': 'offline-request' } }) }
function reply(request: OfflineProtocolRequest): Json {
  if (request.role === 'executor') return { choices: [{ finish_reason: request.ordinal === 1 ? 'tool_calls' : 'stop', message: request.ordinal === 1
    ? { role: 'assistant', content: null, tool_calls: [{ id: 'read-call', type: 'function', function: { name: 'read_file',
      arguments: JSON.stringify({ path: fixtureFilename(request) }) } }] }
    : { role: 'assistant', content: '[FINAL] Read completed' } }], usage: { prompt_tokens: 30, completion_tokens: 40, total_tokens: 70 } }
  const messages = request.body.input as { role: string; content: string }[]
  const input = JSON.parse(messages.find(message => message.role === 'user')!.content) as Json
  const opinion = input.purpose === 'INITIAL_PLAN' ? {
    binding: input.binding,
    plan: { schemaVersion: '1.0', planId: 'offline-model-plan', objective: input.task.objective, assumptions: [],
      constraints: input.task.requiredConstraints, successCriteria: input.task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
      steps: [{ id: 'read', title: 'Read file', description: 'Read approved input once', dependsOn: [], allowedTools: ['read_file'],
        expectedInputs: ['approved-input'], expectedOutputs: ['read observation'], successCriteria: [{ id: 'step-read', type: 'tool_called', target: 'read_file' }], maxAttempts: 1, optional: false }] },
    stepResources: [{ stepId: 'read', resourceIds: ['approved-input'] }],
  } : { reviewTarget: input.reviewTarget, verdict: 'SUPPORTS_COMPLETION',
    criterionAssessments: input.untrustedEvidencePacket.requiredCriterionIds.map((criterionId: string) => ({ criterionId, assessment: 'SUPPORTED',
      evidenceRefs: input.untrustedEvidencePacket.evidenceRefs.map((ref: Json) => ref.evidence_id), reason: 'Offline advisory observation' })),
    evidenceRefs: input.untrustedEvidencePacket.evidenceRefs.map((ref: Json) => ref.evidence_id), concerns: [], requestedEvidence: [],
    reason: 'Opinion does not approve execution', suggestedNextAction: 'CONTINUE_APPROVAL_PROCESS' }
  return { status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(opinion) }] }],
    usage: { input_tokens: 30, output_tokens: 40, total_tokens: 70 } }
}
function fixtureFilename(request: OfflineProtocolRequest): string {
  const messages = request.body.messages as { role: string; content: string }[]
  return (JSON.parse(messages.find(message => message.role === 'user')!.content) as Json).resources[0]
}
async function harness(stage: ReadonlyE2EStage, run: (input: ReadonlyE2EInput, calls: OfflineProtocolRequest[]) => Promise<void>,
  modify: (data: Json, request: OfflineProtocolRequest) => Promise<void> | void = () => {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-readonly-'))
  try {
    const filename = path.join(directory, 'input.txt'), content = 'NON_SENSITIVE_OFFLINE_INPUT_42'
    await writeFile(filename, content)
    const canonical = await realpath(filename)
    const calls: OfflineProtocolRequest[] = []
    const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
    const humans = new Map<string, TrustedHumanConfirmation>()
    const control: OfflineReadonlyControl = { kind: 'OFFLINE_CONTROL_FIXTURE', approvals: trustedLookup(approvals), humans: trustedLookup(humans),
      approve: async candidate => {
        const ref = 'offline-approval', now = new Date().toISOString()
        approvals.set(ref, { expiresAt: new Date(Date.now() + 60000).toISOString(), decision: {
          schema_version: INTEGRATION_SCHEMA_VERSION, review_id: ref, request_id: candidate.approvalRequestId,
          task_id: candidate.handoff.task_id, run_id: candidate.binding.identity.run_id, revision_no: candidate.planRevision,
          review_stage: 'REVISION_REVIEW', decision: 'APPROVED', summary: 'Offline independent trusted control', decided_at: now,
          idempotency_key: createReviewIdempotencyKey(candidate.handoff.task_id, candidate.binding.identity.run_id, candidate.planRevision, 'REVISION_REVIEW'),
        } })
        return ref
      },
      confirm: async (request, bindingDigest, reviewDigest) => {
        const ref = 'offline-human'
        humans.set(ref, { confirmationId: ref, authorityId: request.candidate.handoff.source_agent_id, role: 'supervisor', source: 'TRUSTED_HUMAN_CONFIRMATION',
          bindingDigest, reviewId: request.review!.evidence.reviewId, reviewDigest, confirmedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60000).toISOString(), revoked: false })
        return ref
      } }
    const input: ReadonlyE2EInput = { stage, taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}`, filename: canonical, expectedDigest: digest(content), control,
      transport: createOfflineProtocolTransport(async request => { calls.push(request); const data = reply(request); await modify(data, request); return json(data) }) }
    await run(input, calls)
  } finally { await rm(directory, { recursive: true, force: true }) }
}

for (const stage of ['LIVE-A', 'LIVE-B', 'LIVE-C'] as const) test(`${stage}: actual production modules complete only the selected offline stage`, async () => {
  await harness(stage, async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.status, 'COMPLETED', result.code)
    assert.deepEqual(result.modelRequests, { supervisor: stage === 'LIVE-A' ? 1 : stage === 'LIVE-C' ? 2 : 0, executor: stage === 'LIVE-A' ? 0 : 2 })
    assert.equal(result.toolCalls, stage === 'LIVE-A' ? 0 : 1)
    assert.equal(result.checkpointApproved, stage === 'LIVE-C')
    assert.equal(result.network, 'NETWORK_DISABLED'); assert.equal(result.realDualModelE2E, 'NOT_VERIFIED')
    assert.equal(calls.length, stage === 'LIVE-A' ? 1 : stage === 'LIVE-B' ? 2 : 4)
    assert.equal(result.requestTrace.length, calls.length)
    for (const record of result.requestTrace) { assert.match(record.logicalRequestId, /^logical-/); assert.equal(record.physicalAttemptIds.length, 1); assert.equal(record.reservationIds.length, 1) }
    assert.equal(result.budget!.consumed.provider_attempts, calls.length)
    assert.equal(result.budget!.consumed.turns, stage === 'LIVE-C' ? 3 : 1)
    assert.equal(result.budget!.consumed.agent_attempts, 0); assert.equal(result.budget!.consumed.revisions, 0)
    assert.equal(result.budget!.hasEstimatedUsage, false)
    assert.equal(result.budget!.consumed.output_tokens, calls.length * 40)
    assert.ok(result.traceEventIds.length > 0, 'Both role traces must be observable')
    const serialized = JSON.stringify(result)
    assert.ok(!serialized.includes('NON_SENSITIVE_OFFLINE_INPUT_42'), 'File content must stay out of runner result')
    assert.ok(!serialized.includes('MINICODE_OFFLINE_PROTOCOL_SENTINEL'), 'No credentials'); assert.ok(!serialized.includes('Authorization'), 'No Authorization')
    if (stage === 'LIVE-C') assert.equal(result.budget!.supervisor!.reservations.length, 2)
  })
})

for (const stage of ['LIVE-A', 'LIVE-B', 'LIVE-C'] as const) test(`${stage}: missing or forged capability cannot enable network`, async () => {
  await harness(stage, async (input, calls) => {
    for (const transport of [undefined, { kind: 'OFFLINE_RESPONSE_FIXTURE' as const }]) {
      const result = await runStagedReadonlyE2E({ ...input, transport })
      assert.equal(result.code, 'NETWORK_DISABLED'); assert.equal(result.status, 'BLOCKED'); assert.equal(calls.length, 0)
      assert.equal(result.budget, undefined)
    }
  })
})

const invalidArk: [string, (data: Json) => void, string][] = [
  ['length finish', data => { data.choices[0].finish_reason = 'length' }, 'ARK_FINISH_REASON_INVALID'],
  ['missing finish', data => { delete data.choices[0].finish_reason }, 'ARK_FINISH_REASON_INVALID'],
  ['extra tool', data => { data.choices[0].message.tool_calls.push(structuredClone(data.choices[0].message.tool_calls[0])) }, 'ARK_TOOL_COUNT_INVALID'],
  ['shell tool', data => { data.choices[0].message.tool_calls[0].function.name = 'run_command' }, 'ARK_TOOL_IDENTITY_INVALID'],
  ['missing call ID', data => { delete data.choices[0].message.tool_calls[0].id }, 'ARK_TOOL_IDENTITY_INVALID'],
  ['wrong call type', data => { data.choices[0].message.tool_calls[0].type = 'other' }, 'ARK_TOOL_IDENTITY_INVALID'],
  ['malformed arguments', data => { data.choices[0].message.tool_calls[0].function.arguments = '{' }, 'RAW_PROTOCOL_INVALID'],
  ['outside path', data => { data.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ path: path.resolve('package.json') }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['traversal path', data => { data.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ path: '../input.txt' }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['offset', data => { const fn = data.choices[0].message.tool_calls[0].function; fn.arguments = JSON.stringify({ ...JSON.parse(fn.arguments), offset: 1 }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['unknown arguments', data => { const fn = data.choices[0].message.tool_calls[0].function; fn.arguments = JSON.stringify({ ...JSON.parse(fn.arguments), command: 'ignored' }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['partial usage', data => { delete data.usage.completion_tokens }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['missing usage', data => { delete data.usage }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['negative usage', data => { data.usage.prompt_tokens = -1 }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['fractional usage', data => { data.usage.prompt_tokens = 1.5 }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['incorrect usage total', data => { data.usage.total_tokens = 99 }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['string usage', data => { data.usage.prompt_tokens = '30' }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['extra choice', data => { data.choices.push(structuredClone(data.choices[0])) }, 'ARK_CHOICE_INVALID'],
  ['wrong role', data => { data.choices[0].message.role = 'system' }, 'ARK_CHOICE_INVALID'],
  ['wrong model', data => { data.model = 'unapproved-model' }, 'RAW_MODEL_MISMATCH'],
]
for (const [name, mutate, code] of invalidArk) test(`LIVE-B rejects ${name} before entering read tool`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.code, code); assert.equal(result.status, 'FAILED'); assert.equal(result.toolCalls, 0)
    assert.equal(calls.length, 1); assert.equal(result.checkpointApproved, false)
    assert.equal(result.budget!.executor!.consumed.provider_attempts, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true)
    assert.equal(result.requestTrace[0].physicalAttemptIds.length, 1)
  }, data => mutate(data))
})

for (const [name, mutate] of [
  ['invalid plan JSON', (data: Json) => { data.output[0].content[0].text = '{' }],
  ['missing plan binding', (data: Json) => { const plan = JSON.parse(data.output[0].content[0].text); delete plan.binding; data.output[0].content[0].text = JSON.stringify(plan) }],
  ['incomplete status', (data: Json) => { data.status = 'incomplete' }],
  ['Supervisor tool output', (data: Json) => { data.output = [{ type: 'function_call', name: 'read_file', arguments: '{}' }] }],
  ['partial Responses Usage', (data: Json) => { delete data.usage.input_tokens }],
] as const) test(`LIVE-A ${name} stops without Handoff or Executor`, async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0)
    assert.equal(result.checkpointApproved, false); assert.equal(result.modelRequests.executor, 0)
    assert.equal(result.budget!.consumed.provider_attempts, 1)
  }, data => mutate(data))
})

for (const [name, mutate] of [
  ['second tool call', (data: Json) => { data.choices[0].message.tool_calls = [{ id: 'second', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }],
  ['length final', (data: Json) => { data.choices[0].finish_reason = 'length' }],
  ['empty final', (data: Json) => { data.choices[0].message.content = '' }],
  ['partial final Usage', (data: Json) => { delete data.usage.prompt_tokens }],
] as const) test(`LIVE-B rejects ${name} after retaining first tool and request facts`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.status, 'FAILED'); assert.equal(result.toolCalls, 1); assert.equal(result.fileDigestVerified, true)
    assert.equal(calls.length, 2); assert.equal(result.budget!.consumed.provider_attempts, 2); assert.equal(result.budget!.consumed.tool_calls, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true)
  }, (data, request) => { if (request.ordinal === 2) mutate(data) })
})

test('oversized file, directory, symlink and unapproved digest are rejected before any model request', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const directory = path.dirname(input.filename), link = path.join(directory, 'directory-link')
    await symlink(directory, link, 'junction')
    for (const filename of [directory, link]) {
      const result = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`, filename })
      assert.equal(result.code, 'INPUT_NOT_REGULAR_FILE'); assert.equal(calls.length, 0)
    }
    const invalidDigest = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`, expectedDigest: '0'.repeat(64) })
    assert.equal(invalidDigest.code, 'INPUT_DIGEST_CHANGED')
    await writeFile(input.filename, 'x'.repeat(1025))
    const oversized = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}` })
    assert.equal(oversized.code, 'INPUT_TOO_LARGE'); assert.equal(calls.length, 0)
  })
})

for (const replacement of [false, true]) test(`file ${replacement ? 'identity replacement' : 'digest change'} after preflight cannot start another request`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    const transport = createOfflineProtocolTransport(async request => {
      calls.push(request)
      if (replacement) await rename(input.filename, input.filename + '.old')
      await writeFile(input.filename, 'changed after preflight')
      return json(reply(request))
    })
    const result = await runStagedReadonlyE2E({ ...input, transport })
    assert.equal(result.code, replacement ? 'INPUT_IDENTITY_CHANGED' : 'INPUT_DIGEST_CHANGED')
    assert.equal(result.fileDigestVerified, false); assert.equal(calls.length, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.equal(result.checkpointApproved, false)
  })
})

test('invalid static sum, lower model budget and lower tool budget fail closed', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-B')
    const invalid = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, taskCap: { ...defaults.taskCap, provider_attempts: 1 } } })
    assert.match(invalid.code, /TASK_BUDGET_ALLOCATION_EXCEEDED/); assert.equal(calls.length, 0)
    const noModel = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`,
      allocation: { ...defaults, executorAllocation: { ...defaults.executorAllocation, provider_attempts: 0 } } })
    assert.notEqual(noModel.status, 'COMPLETED'); assert.equal(calls.length, 0)
    const noTool = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`,
      allocation: { ...defaults, executorAllocation: { ...defaults.executorAllocation, tool_calls: 0 } } })
    assert.notEqual(noTool.status, 'COMPLETED'); assert.equal(calls.length, 0); assert.equal(noTool.toolCalls, 0)
  })
})

test('one Executor physical permit cannot fund a second model call', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-B')
    const result = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, executorAllocation: { ...defaults.executorAllocation, provider_attempts: 1 } } })
    assert.equal(calls.length, 1); assert.equal(result.toolCalls, 1); assert.notEqual(result.status, 'COMPLETED')
    assert.equal(result.budget!.consumed.provider_attempts, 1)
  })
})

test('planning consumes the same Supervisor permit pool needed by review', async () => {
  await harness('LIVE-C', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-C')
    const result = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, supervisorAllocation: { ...defaults.supervisorAllocation, provider_attempts: 1 } } })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(result.modelRequests.supervisor, 1); assert.equal(calls.length, 3)
    assert.equal(result.checkpointApproved, false); assert.equal(result.budget!.supervisor!.consumed.provider_attempts, 1)
  })
})

test('HUMAN_REQUIRED cannot be satisfied by model support alone', async () => {
  await harness('LIVE-C', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, confirm: async () => undefined } })
    assert.equal(result.status, 'BLOCKED'); assert.equal(result.code, 'PENDING_HUMAN_CONFIRMATION')
    assert.equal(calls.length, 4); assert.equal(result.checkpointApproved, false)
  })
})

test('missing synchronous authority and missing approval stop before Executor', async () => {
  await harness('LIVE-C', async (input, calls) => {
    const noSource = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, approvals: async () => undefined } })
    assert.equal(noSource.code, 'TRUSTED_CONTROL_SOURCE_REQUIRED'); assert.equal(calls.length, 0)
    const noApproval = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, approve: async () => undefined } })
    assert.equal(noApproval.code, 'HANDOFF_APPROVAL_REQUIRED'); assert.equal(calls.length, 1)
  })
})

for (const status of ['cancel', 'block', 'revoke'] as const) test(`authority ${status} while response waits blocks tool and subsequent requests`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    let domain: Parameters<NonNullable<OfflineReadonlyControl['onDomain']>>[0] | undefined
    let approved: Awaited<ReturnType<OfflineReadonlyControl['approvals']>>
    const transport = createOfflineProtocolTransport(async request => {
      calls.push(request)
      if (status === 'cancel') await domain!.cancel()
      else if (status === 'block') await domain!.block()
      else approved = undefined
      return json(reply(request))
    })
    const original = input.control!
    const approvals = Object.assign(async () => approved, { readCurrent: () => approved ? { generation: 'issued', value: approved } : undefined })
    const control: OfflineReadonlyControl = { ...original, approvals,
      approve: async candidate => { const ref = await original.approve(candidate); approved = await original.approvals(ref!); return ref },
      onDomain: async value => { domain = value } }
    const result = await runStagedReadonlyE2E({ ...input, transport, control })
    assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0); assert.equal(result.checkpointApproved, false)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.notEqual(result.status, 'COMPLETED')
  })
})

test('actual output overrun remains recorded and blocks tool/new model work', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.code, 'ACCOUNTING_EXCEEDED'); assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0)
    assert.equal(result.budget!.executor!.consumed.output_tokens, 1000); assert.equal(result.budget!.hasEstimatedUsage, false)
    assert.ok(result.budget!.roleAccountingExceeded.executor.includes('output_tokens'))
  }, data => { data.usage.completion_tokens = 1000; data.usage.total_tokens = 1030 })
})

test('HTTP 503 is retained as one failed estimated attempt without task or HTTP retry', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => { calls.push(request); return json({ error: 'offline HTTP failure' }, 503) }) })
    assert.equal(result.code, 'PROVIDER_HTTP_FAILURE'); assert.equal(calls.length, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.equal(result.budget!.hasEstimatedUsage, true)
  })
})

test('same Task/Run cannot repeat a completed stage and acquire fresh ledgers', async () => {
  await harness('LIVE-A', async (input, calls) => {
    assert.equal((await runStagedReadonlyE2E(input)).status, 'COMPLETED')
    const repeated = await runStagedReadonlyE2E(input)
    assert.equal(repeated.code, 'TASK_BUDGET_ALLOCATION_CONFLICT'); assert.equal(calls.length, 1)
  })
})

for (const [criterionType, expected] of [['tool_not_called', 'FAIL'], ['custom_evaluator', 'INCONCLUSIVE']] as const) test(`LIVE-C deterministic ${expected} stops before semantic review or human approval`, async () => {
  await harness('LIVE-C', async (input, calls) => {
    let confirmations = 0
    const result = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, confirm: async () => { confirmations++; return undefined } } })
    assert.equal(result.deterministicValidation, expected); assert.equal(result.checkpointApproved, false)
    assert.equal(calls.length, 3); assert.equal(result.modelRequests.supervisor, 1); assert.equal(confirmations, 0)
  }, (data, request) => {
    if (request.role === 'supervisor' && request.ordinal === 1) {
      const plan = JSON.parse(data.output[0].content[0].text) as Json
      plan.plan.steps[0].successCriteria[0].type = criterionType
      data.output[0].content[0].text = JSON.stringify(plan)
    }
  })
})

for (const forged of [false, true]) test(`LIVE-C ${forged ? 'forged Checkpoint approval in review JSON' : 'semantic concerns'} cannot approve`, async () => {
  await harness('LIVE-C', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(result.checkpointApproved, false); assert.equal(calls.length, 4)
  }, (data, request) => {
    if (request.role === 'supervisor' && request.ordinal === 2) {
      const opinion = JSON.parse(data.output[0].content[0].text) as Json
      if (forged) opinion.checkpointApproved = true
      else { opinion.verdict = 'CONCERNS'; opinion.concerns = ['Offline concern']; opinion.criterionAssessments.forEach((item: Json) => { item.assessment = 'CONCERN' }) }
      data.output[0].content[0].text = JSON.stringify(opinion)
    }
  })
})

test('deadline expiry after a response stops before tool work and never repeats the task', async () => {
  await harness('LIVE-B', async (input, calls) => {
    let offset = 0
    const result = await runStagedReadonlyE2E({ ...input, clock: () => new Date(Date.now() + offset), transport: createOfflineProtocolTransport(async request => {
      calls.push(request); offset += 180001; return json(reply(request))
    }) })
    assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); assert.equal(result.toolCalls, 0); assert.equal(calls.length, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1)
  })
})

test('a transport connection exception is not retried and keeps estimated sent accounting', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => { calls.push(request); throw new TypeError('offline transport exception') }) })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true); assert.equal(result.budget!.consumed.provider_attempts, 1)
    assert.equal(result.requestTrace[0].physicalAttemptIds.length, 1)
  })
})

test('raw oversized response and unbounded allocation are rejected', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-A')
    const cap = { ...defaults.taskCap, input_tokens: 32000 }
    const larger = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, taskCap: cap, supervisorAllocation: { ...defaults.supervisorAllocation, input_tokens: 32000 } } })
    assert.equal(larger.code, 'STAGE_BUDGET_TOO_LARGE'); assert.equal(calls.length, 0)
    const huge = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`, transport: createOfflineProtocolTransport(async request => {
      calls.push(request); return json({ status: 'completed', extra: 'x'.repeat(65536) })
    }) })
    assert.equal(huge.code, 'RAW_RESPONSE_TOO_LARGE'); assert.equal(calls.length, 1)
  })
})

test('Supervisor zero physical allocation refuses planning before transmission', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-A')
    const result = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, supervisorAllocation: { ...defaults.supervisorAllocation, provider_attempts: 0 } } })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 0)
    assert.equal(result.budget!.consumed.provider_attempts, 0)
  })
})

test('configuration-shaped data cannot replace fixed providers, credential refs or enable real transport', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const data = { ...input, transport: undefined, allowNetwork: true, networkAuthorization: true,
      supervisorCredentialRef: 'env:UNAUTHORIZED_KEY', executorCredentialRef: 'env:UNAUTHORIZED_KEY' }
    const blocked = await runStagedReadonlyE2E(data)
    assert.equal(blocked.code, 'NETWORK_DISABLED'); assert.equal(calls.length, 0)
  })
})

for (const altered of ['binding', 'expired'] as const) test(`HUMAN_REQUIRED rejects ${altered} confirmation from the trusted lookup`, async () => {
  await harness('LIVE-C', async (input, calls) => {
    const original = input.control!.humans
    const change = (value: TrustedHumanConfirmation) => ({ ...value,
      ...(altered === 'binding' ? { bindingDigest: '0'.repeat(64) } : { expiresAt: new Date(Date.now() - 1000).toISOString() }) })
    const humans = Object.assign(async (ref: string) => { const value = await original(ref); return value && change(value) },
      { readCurrent: (ref: string) => { const current = original.readCurrent!(ref); return current && { ...current, value: change(current.value) } } })
    const result = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, humans } })
    assert.equal(result.code, 'HUMAN_CONFIRMATION_INVALID'); assert.equal(result.checkpointApproved, false); assert.equal(calls.length, 4)
  })
})

test('non UTF-8 input is refused before requests even with matching byte digest', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const bytes = Buffer.from([0xff, 0xfe])
    await writeFile(input.filename, bytes)
    const result = await runStagedReadonlyE2E({ ...input, expectedDigest: digest(bytes) })
    assert.equal(result.code, 'INPUT_NOT_UTF8'); assert.equal(calls.length, 0)
  })
})

for (const stage of ['LIVE-B', 'LIVE-C'] as const) test(`${stage}: an unresolved trusted confirmation stops at the task deadline`, async context => {
  await harness(stage, async (input, calls) => {
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const never = async () => { entered(); return new Promise<string>(() => undefined) }
    context.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const control = { ...input.control!, ...(stage === 'LIVE-B' ? { approve: never } : { confirm: never }) }
      const pending = runStagedReadonlyE2E({ ...input, control })
      await waiting
      context.mock.timers.tick(180001)
      const result = await pending
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED')
      assert.equal(result.checkpointApproved, false)
      assert.equal(calls.length, stage === 'LIVE-B' ? 0 : 4)
      assert.equal(result.budget!.consumed.provider_attempts, calls.length)
    } finally { context.mock.timers.reset() }
  })
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const drainContinuations = () => new Promise<void>(resolve => setImmediate(resolve))
type FinalLookupPoint = 'final-verification' | 'adoption-authorization' | 'adoption-human'

/** Hooks mark real service entry; the gated lookup and every control decision still use production code. */
async function finalLookupCase(context: TestContext, point: FinalLookupPoint,
  exercise: (state: {
    advance: (milliseconds: number) => void; setTrustedElapsed: (milliseconds: number) => void; elapsed: () => number; release: () => void
    pending: ReturnType<typeof runStagedReadonlyE2E>; settled: () => boolean; closed: () => number
    assertDescriptorClosed: () => Promise<void>; domain: ExecutionDomain
    checkpoint: NonNullable<ReturnType<typeof getSingleStepCheckpoint>>; calls: OfflineProtocolRequest[]
    revoke: () => void; background: () => Promise<void>
  }) => Promise<void>, verificationDelay = 0) {
  await harness('LIVE-C', async (input, calls) => {
    const entered = deferred<void>(), gate = deferred<void>(), background = deferred<void>()
    const baseTime = Date.now() + 1000
    let elapsed = 0, armed = false, used = false, settled = false, closed = 0, revoked = false
    let domain!: ExecutionDomain, checkpoint!: NonNullable<ReturnType<typeof getSingleStepCheckpoint>>
    let fileHandle: { stat: () => Promise<unknown> } | undefined
    const reviewPrototype = SupervisorSemanticReviewService.prototype
    const adoptionPrototype = SemanticReviewControlAdoptionBridge.prototype
    const originalVerify = reviewPrototype.lookupVerifiedReview, originalAdopt = adoptionPrototype.adopt
    const originalClose = PinnedReadonlyInput.prototype.close
    const clock = () => new Date(baseTime + elapsed)
    const decorate = <T extends { expiresAt: string }>(lookup: TrustedAuthorizationLookup<T>, kind: 'authorization' | 'human'): TrustedAuthorizationLookup<T> => {
      const extend = (value: T | undefined) => value && { ...value, expiresAt: new Date(baseTime + 600000).toISOString() }
      return Object.assign(async (ref: string) => {
        if (armed && !used && ((point === 'adoption-human') === (kind === 'human'))) {
          used = true; entered.resolve(); await gate.promise
        }
        return revoked ? undefined : extend(await lookup(ref))
      }, { readCurrent: (ref: string) => {
        const current = revoked ? undefined : lookup.readCurrent!(ref)
        return current && { generation: current.generation, value: extend(current.value)! }
      } })
    }
    reviewPrototype.lookupVerifiedReview = async function (...args) {
      checkpoint = getSingleStepCheckpoint(args[1].result, args[1].domain, args[1].checkpointId)!
      if (point === 'final-verification') armed = true
      try {
        const result = await originalVerify.apply(this, args)
        if (verificationDelay && !armed) { elapsed += verificationDelay; context.mock.timers.tick(verificationDelay) }
        return result
      }
      finally { if (point === 'final-verification') background.resolve() }
    }
    adoptionPrototype.adopt = async function (...args) {
      if (point !== 'final-verification') armed = true
      try { return await originalAdopt.apply(this, args) }
      finally { if (point !== 'final-verification') background.resolve() }
    }
    PinnedReadonlyInput.prototype.close = async function () {
      await originalClose.call(this)
      fileHandle = (this as unknown as { handle: { stat: () => Promise<unknown> } }).handle
      closed++
    }
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = runStagedReadonlyE2E({ ...input, clock, control: { ...input.control!,
      approvals: decorate(input.control!.approvals, 'authorization'), humans: decorate(input.control!.humans, 'human'),
      onDomain: async value => { domain = value } } })
    void pending.then(() => { settled = true })
    try {
      await entered.promise
      await exercise({ advance: milliseconds => { elapsed += milliseconds; context.mock.timers.tick(milliseconds) },
        setTrustedElapsed: milliseconds => { elapsed = milliseconds }, elapsed: () => elapsed,
        release: () => gate.resolve(), pending, settled: () => settled, closed: () => closed, domain, checkpoint, calls,
        revoke: () => { revoked = true }, background: () => background.promise,
        assertDescriptorClosed: async () => {
          assert.equal(closed, 1)
          await assert.rejects(fileHandle!.stat(), { code: 'EBADF' })
        } })
    } finally {
      gate.resolve(); await pending; await background.promise
      context.mock.timers.reset()
      reviewPrototype.lookupVerifiedReview = originalVerify; adoptionPrototype.adopt = originalAdopt
      PinnedReadonlyInput.prototype.close = originalClose
    }
  })
}

for (const point of ['final-verification', 'adoption-authorization', 'adoption-human'] as const)
  test(`final Deadline: ${point} ends waiting and closes descriptor at the original deadline`, { timeout: 5000 }, async context => {
    await finalLookupCase(context, point, async state => {
      state.advance(180000)
      await drainContinuations()
      const result = await state.pending
      assert.equal(state.settled(), true, 'Runner must settle even while the final lookup is unresolved')
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); assert.equal(result.checkpointApproved, false)
      await state.assertDescriptorClosed()
      assert.equal(state.calls.length, 4); assert.equal(result.toolCalls, 1)
      assert.equal(result.budget!.consumed.provider_attempts, 4); assert.equal(result.budget!.consumed.tool_calls, 1)
      assert.equal(result.budget!.reserved.provider_attempts, 0); assert.equal(result.budget!.reserved.tool_calls, 0)
      assert.ok(result.traceEventIds.length > 0, 'Completed work must retain trace references')
      assert.equal(state.domain.status, 'CANCELLED')
      assert.throws(() => state.domain.assertExecutionAllowed(), /CANCELLED|barrier is active/)
      // Even a trusted clock rewind cannot restore the terminated run's commit authority.
      state.setTrustedElapsed(0)
      state.release(); await state.background(); await drainContinuations()
      assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.checkpoint.decision, undefined)
      assert.equal(state.calls.length, 4)
      assert.equal(state.domain.trace.read().filter(event => event.event_type === 'CHECKPOINT_DECIDED').length, 0)
      const ledger = await state.domain.budget.getLedgerSnapshot()
      assert.deepEqual(ledger.consumed, result.budget!.executor!.consumed)
    })
  })

for (const point of ['final-verification', 'adoption-authorization', 'adoption-human'] as const) {
  test(`final Deadline: ${point} completed just before deadline remains legal`, async context => {
    await finalLookupCase(context, point, async state => {
      state.advance(179999); state.release()
      const result = await state.pending
      assert.equal(result.status, 'COMPLETED', result.code); assert.equal(result.checkpointApproved, true)
      assert.equal(state.checkpoint.status, 'APPROVED'); assert.equal(state.calls.length, 4)
      await state.assertDescriptorClosed()
      const decisions = state.domain.trace.read().filter(event => event.event_type === 'CHECKPOINT_DECIDED')
      // Runtime and its control bridge both trace the same single decision.
      assert.equal(new Set(decisions.map(event => event.decision_id)).size, 1)
      assert.equal(decisions[0].decision_id, state.checkpoint.decision!.decision_id)
    })
  })
  test(`final Deadline: ${point} returns after trusted expiry before timer delivery`, async context => {
    await finalLookupCase(context, point, async state => {
      state.setTrustedElapsed(180001); state.release()
      const result = await state.pending
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); assert.equal(result.checkpointApproved, false)
      await state.background(); await state.assertDescriptorClosed()
      assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.checkpoint.decision, undefined)
      assert.equal(state.calls.length, 4)
    })
  })
}

for (const competing of ['revoke', 'BLOCKED', 'CANCELLED'] as const)
  test(`final Deadline: adoption timeout concurrent with ${competing} never commits`, async context => {
    await finalLookupCase(context, 'adoption-human', async state => {
      if (competing === 'revoke') state.revoke()
      else if (competing === 'BLOCKED') await state.domain.block()
      else await state.domain.cancel()
      state.advance(180000)
      const result = await state.pending
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); await state.assertDescriptorClosed()
      state.release(); await state.background(); await drainContinuations()
      assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.checkpoint.decision, undefined)
      assert.equal(state.calls.length, 4); assert.equal(result.toolCalls, 1)
      assert.equal(result.budget!.consumed.provider_attempts, 4)
      if (competing !== 'revoke') assert.equal(state.domain.status, competing)
    })
  })

test('final Deadline: verification and adoption share one absolute deadline', async context => {
  await finalLookupCase(context, 'adoption-authorization', async state => {
    assert.equal(state.elapsed(), 90000)
    state.advance(89999); await drainContinuations()
    assert.equal(state.settled(), false, 'Only one millisecond of the original task allowance remains')
    state.advance(1)
    const result = await state.pending
    assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); await state.assertDescriptorClosed()
    state.release(); await state.background()
    assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.calls.length, 4)
  }, 90000)
})

test('final Deadline: a real timer expiry revokes authority even if the trusted clock has not advanced', async context => {
  await finalLookupCase(context, 'adoption-human', async state => {
    state.advance(180000); state.setTrustedElapsed(0)
    const result = await state.pending
    assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED')
    state.release(); await state.background()
    assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.calls.length, 4)
    await state.assertDescriptorClosed()
  })
})

test('the fixed 20-second HTTP timeout also stops a response body that never completes', { timeout: 25000 }, async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      calls.push(request)
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')) } }))
    }) })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.equal(result.budget!.hasEstimatedUsage, true)
    assert.equal(result.requestTrace[0].physicalAttemptIds.length, 1)
  })
})
