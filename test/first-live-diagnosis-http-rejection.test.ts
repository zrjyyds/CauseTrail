import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { it } from 'node:test'
import { freezeDiagnosisInput } from '../src/multi-agent/supervisor-diagnosis-contract.js'
import { createOfflineDiagnosisRuntime, simulatedDiagnosisAnswer } from '../src/multi-agent/supervisor-diagnosis-offline.js'
import { bindDiagnosisSession } from '../src/multi-agent/supervisor-diagnosis-session.js'
import { SupervisorPlanningService } from '../src/multi-agent/supervisor-planning-service.js'
import { AgentRuntime, ExplicitModelRouter, ProviderRegistry, createModelCapability, createProviderConfiguration } from '../src/runtime/index.js'
import { OpenAIResponsesProvider } from '../src/runtime/provider/openai-responses-provider.js'
import { referenceHash } from '../src/web/diagnostic-reference-input.js'

const preparation = 'D:/MiniCode/minicode-reproduction/outputs/causetrail-supervisor-diagnosis-live-preparation-9fc18b3b353542f0a98f22de13c16a8c/prepared-live-release'
async function inputFixture() {
  const manifest = JSON.parse(await readFile(`${preparation}/frozen-diagnosis.json`, 'utf8'))
  const raw = await readFile(`${preparation}/t0.json`, 'utf8')
  assert.equal(referenceHash(raw), '06b6bb5e2d69f6fa086457c413ea5d76d76bae5b01dc51bff05d3be3c4f2e15b')
  return freezeDiagnosisInput(JSON.parse(raw), manifest.diagnosisId)
}

async function httpFixture(status: number) {
  const input = await inputFixture()
  const base = await createOfflineDiagnosisRuntime(input)
  const model = { provider_id: 'trial-supervisor', model_id: 'gpt-6.1-sol', model_version: 'offline-http-rejection-replay' }
  let physicalRequests = 0
  const provider = new OpenAIResponsesProvider(createProviderConfiguration({ provider_id: model.provider_id,
    type: 'openai-responses', base_url: 'https://diagnosis-offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
    options: { stream: false, max_retries: 0, request_timeout_ms: 150000, max_output_tokens: 4096 } }), {
    binding: 'SUPERVISOR_TEXT_ONLY', credentialResolver: () => 'OFFLINE_NON_SECRET_PLACEHOLDER',
    fetchImpl: async (_target, init) => {
      physicalRequests++
      const request = JSON.parse(String(init?.body))
      assert.equal(request.stream, false)
      assert.equal(request.model, model.model_id)
      assert.deepEqual(request.tools, [])
      assert.equal(physicalRequests, 1)
      const body = status === 200 ? { id: 'resp-offline-control', status: 'completed', model: model.model_id,
        usage: { input_tokens: 2000, output_tokens: 500, total_tokens: 2500 },
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(simulatedDiagnosisAnswer(input)) }] }] } : {}
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    },
  })
  const registry = new ProviderRegistry()
  registry.registerProvider(provider)
  const runtime = new AgentRuntime(base.runtime.context, undefined, base.runtime.trace, base.runtime.budget, new ExplicitModelRouter(registry, { supervisor: model }))
  bindDiagnosisSession(runtime, { taskId: runtime.context.run.task_id, runId: runtime.context.run.run_id,
    inputDigest: input.inputDigest, diagnosisId: input.payload.diagnosisId, mode: 'MOCK_PRECHECK', provider })
  return { input, runtime, count: () => physicalRequests, dispose: async () => { await provider.dispose(); await base.dispose() } }
}

it('archived first LIVE rejection is HTTP 502, not a diagnosis Schema or original SSE output rejection', async () => {
  const record = JSON.parse(await readFile(`${preparation}/live-result/result.json`, 'utf8'))
  assert.equal(record.status, 'REJECTED')
  assert.equal(record.state.httpStatus, 502)
  assert.equal(record.state.firstError, 'DIAGNOSIS_HTTP_REJECTED')
  assert.equal(record.state.physicalRequests, 1)
  assert.equal(record.state.realModelRequests, 1)
  assert.equal(record.state.billing, 'POSSIBLY_BILLED_NO_RETRY')
  assert.equal(record.state.terminal, 'NOT_OBSERVED')
  assert.equal(record.state.usage, null)
  assert.equal(record.state.modelMatches, null)
  assert.equal(record.result.code, 'DIAGNOSIS_PROVIDER_REJECTED')
  assert.equal(record.result.responseContract, 'NOT_VALIDATED')
  for (const criterion of ['diagnosis-schema', 'diagnosis-binding', 'diagnosis-references', 'diagnosis-contract']) {
    const item = record.result.evaluationItems.find((entry: { criterionId: string }) => entry.criterionId === criterion)
    assert.equal(item.resultStatus, 'NOT_RUN')
    assert.equal(item.denominator, 0)
  }
  assert.equal(record.toolsExecuted, 0)
  assert.equal(record.repairsExecuted, 0)
  assert.equal(record.checkpointAuthority, 'NONE')
  const exit = JSON.parse(await readFile(`${preparation}/live-result/node-exit.json`, 'utf8'))
  assert.equal(exit.exitCode, 1)
  assert.equal(exit.status, 'REJECTED')
})

it('offline HTTP 502 through the original non-streaming Provider and Supervisor rejects once without downstream scoring', async () => {
  const fixture = await httpFixture(502)
  try {
    const result = await new SupervisorPlanningService(fixture.runtime).diagnose(fixture.input)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'DIAGNOSIS_PROVIDER_REJECTED')
    assert.equal(fixture.count(), 1)
    assert.equal(result.executionAuthorized, false)
    assert.ok('evaluationItems' in result && result.evaluationItems)
    assert.equal(result.evaluationItems.find(item => item.criterionId === 'diagnosis-provider')?.resultStatus, 'FAIL')
    assert.equal(result.evaluationItems.find(item => item.criterionId === 'diagnosis-schema')?.resultStatus, 'NOT_RUN')
    assert.equal(result.evaluationItems.find(item => item.criterionId === 'diagnosis-root-accuracy')?.resultStatus, 'NOT_SCORABLE')
    const repeated = await new SupervisorPlanningService(fixture.runtime).diagnose(fixture.input)
    assert.equal(repeated.code, 'DIAGNOSIS_RUNTIME_ALREADY_CONSUMED')
    assert.equal(fixture.count(), 1)
  } finally { await fixture.dispose() }
})

it('legal offline non-streaming diagnosis still passes the contract without gaining execution authority', async () => {
  const fixture = await httpFixture(200)
  try {
    const result = await new SupervisorPlanningService(fixture.runtime).diagnose(fixture.input)
    assert.equal(result.ok, true)
    assert.equal(result.status, 'PASS_OFFLINE_CONTRACT')
    assert.equal(result.executionAuthorized, false)
    assert.equal(fixture.count(), 1)
    assert.ok('validation' in result && result.validation.ok)
    assert.equal(result.validation.rootCauseStatus, 'NOT_VERIFIED')
    assert.equal(result.validation.value.conclusion.status, 'INSUFFICIENT_EVIDENCE')
  } finally { await fixture.dispose() }
})
