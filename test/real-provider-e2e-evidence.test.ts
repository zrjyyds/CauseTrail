import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { runRealProviderScenario, runRealProviderSuite } from '../src/real-agent/e2e-runner.js'
import { createInjectedE2ETransport, injectedChatResponse, injectedSseResponse } from '../src/real-agent/e2e-fixtures.js'
import { resolveRealE2EConfig, REAL_E2E_OUTPUT_AREA, type RealE2EResult } from '../src/real-agent/e2e-config.js'
import { E2EEvidenceCollector, RealE2EEvidenceSchema, evidenceHash, safeE2EValue, type RealE2EEvidence } from '../src/real-agent/e2e-evidence.js'
import { validateRealProviderEvidence, validateRealProviderSuite } from '../src/real-agent/e2e-acceptance.js'

describe('Persisted E2E evidence and independent acceptance', { concurrency: false }, () => {
  let root: string
  let results: RealE2EResult[]
  let suiteRoot: string
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'minicode-evidence-tests-'))
    results = await runRealProviderSuite({ config: resolveRealE2EConfig(['--offline']), outputRoot: root,
      transportForScenario: createInjectedE2ETransport, onExecutionRoot: value => { suiteRoot = value } })
    assert.equal(results.length, 7)
  })
  after(async () => { if (root) await rm(root, { recursive: true, force: true }) })
  const resultFor = (scenario: string) => results.find(r => r.scenario_id === scenario)!
  const directoryFor = (scenario: string) => path.dirname(resultFor(scenario).trace_refs[0])
  async function receipt(scenario: string) {
    return RealE2EEvidenceSchema.parse(JSON.parse(await readFile(path.join(directoryFor(scenario), 'evidence.json'), 'utf8')))
  }
  async function tamper(scenario: string, change: (r: RealE2EEvidence) => void) {
    const dir = directoryFor(scenario)
    const file = path.join(dir, 'evidence.json'), hashesFile = path.join(dir, 'artifact-hashes.json')
    const original = await readFile(file, 'utf8'), hashes = await readFile(hashesFile, 'utf8')
    try {
      const object = JSON.parse(original) as RealE2EEvidence
      change(object)
      const changed = JSON.stringify(object)
      await writeFile(file, changed)
      // Update the checksum too: these tests must exercise semantic validation, not just hash mismatch.
      await writeFile(hashesFile, JSON.stringify({ ...JSON.parse(hashes), 'evidence.json': evidenceHash(changed) }))
      const validation = await validateRealProviderEvidence(dir, scenario)
      assert.equal(validation.formal_acceptance, 'BLOCKED', JSON.stringify(validation))
    } finally { await writeFile(file, original); await writeFile(hashesFile, hashes) }
  }
  for (const scenario of ['RP01', 'RP02', 'RP03', 'RP04', 'RP05', 'RP06', 'RP07']) {
    it(`${scenario} independently verifies retained actual observations after workspace cleanup`, async () => {
      const result = resultFor(scenario)
      assert.equal(result.classification, 'PASS')
      await assert.rejects(stat(result.workspace), /ENOENT/)
      const validation = await validateRealProviderEvidence(directoryFor(scenario), scenario)
      assert.equal(validation.evidence_level, 'INDEPENDENTLY_VERIFIABLE', JSON.stringify(validation))
      assert.equal(validation.formal_acceptance, 'PASS')
      const e = await receipt(scenario)
      assert.equal(e.execution_id, result.execution_id)
      assert.ok(e.source_event_refs.length > 0)
      assert.equal(e.capture_failures, 0)
    })
  }
  it('RP01 captures actual response text, finish reason and physical/logical references', async () => {
    const e = await receipt('RP01')
    assert.equal(e.actual_observation.models[0].text?.text, 'MINICODE_OK')
    assert.equal(e.actual_observation.models[0].finish_reason, 'stop')
    assert.equal(e.actual_observation.models[0].physical_attempt_refs.length, 1)
  })
  it('RP02 captures text callbacks and parser completion proof without raw SSE', async () => {
    const e = await receipt('RP02')
    assert.equal(e.actual_observation.stream.delta_event_count, 2)
    assert.equal(e.actual_observation.stream.stream_established, true)
    assert.equal(e.actual_observation.stream.terminal_completion_observed, true)
    assert.equal(e.actual_observation.stream.reconstructed_text.text, 'MINICODE_OK')
    assert.ok(!JSON.stringify(e).includes('data: [DONE]'))
  })
  it('RP04 retains actual bytes, digest and workspace before cleanup; RP05 retains actual exit/stdout', async () => {
    const file = (await receipt('RP04')).actual_observation.tools[0].file!
    assert.equal(file.actual.text, '42\n'); assert.equal(file.actual.sha256, evidenceHash('42\n'))
    assert.equal(file.workspace, resultFor('RP04').workspace)
    const shell = (await receipt('RP05')).actual_observation.tools[0].shell!
    assert.equal(shell.exit_code, 0); assert.equal(shell.stdout.text?.trim(), '42'); assert.equal(shell.stderr.text, '')
  })
  it('RP06 retains exact tool result association and ordered model/tool execution facts', async () => {
    const e = await receipt('RP06'), tool = e.actual_observation.tools[0]
    const [first, second] = e.actual_observation.models
    assert.equal(first.tool_calls[0].tool_call_ref, tool.tool_call_ref)
    assert.equal(second.submitted_tool_results[0].tool_call_ref, tool.tool_call_ref)
    assert.ok(first.response_order < tool.start_order && tool.start_order < tool.execution_order!
      && tool.execution_order! < tool.result_order! && tool.result_order! < second.request_order)
  })
  const mutations: Array<[string, string, (e: RealE2EEvidence) => void]> = [
    ['RP01', 'missing actual response', e => { e.actual_observation.models[0].text = null }],
    ['RP01', 'incorrect safe actual text', e => { e.actual_observation.models[0].text = safeE2EValue('42') }],
    ['RP01', 'request ID mismatch', e => { e.actual_observation.models[0].request_ids = ['wrong'] }],
    ['RP01', 'logical ID mismatch', e => { e.actual_observation.models[0].logical_request_ref = 'wrong' }],
    ['RP01', 'physical ID mismatch', e => { e.actual_observation.models[0].physical_attempt_refs = ['wrong'] }],
    ['RP01', 'Trace reference mismatch', e => { e.source_event_refs[0].event_id = 'wrong' }],
    ['RP01', 'capture failure hidden by observer', e => { e.capture_failures = 1 }],
    ['RP02', 'missing streaming terminal', e => { e.actual_observation.stream.terminal_completion_observed = false }],
    ['RP02', 'missing stream establishment', e => { e.actual_observation.stream.stream_established = false }],
    ['RP02', 'missing streaming finish reason', e => { e.actual_observation.stream.finish_reason = null }],
    ['RP02', 'missing delta callbacks', e => { e.actual_observation.stream.delta_event_count = 0 }],
    ['RP03', 'missing arguments schema validation', e => { e.actual_observation.tools[0].schema_validation = false }],
    ['RP03', 'permission denial', e => { e.actual_observation.tools[0].role_permission = false }],
    ['RP03', 'invalid normalized arguments', e => { e.actual_observation.tools[0].arguments = null }],
    ['RP04', 'missing file actual observation', e => { e.actual_observation.tools[0].file = null }],
    ['RP04', 'file absent', e => { e.actual_observation.tools[0].file!.exists = false }],
    ['RP04', 'wrong file digest', e => { e.actual_observation.tools[0].file!.actual.sha256 = '0'.repeat(64) }],
    ['RP04', 'workspace mismatch', e => { e.actual_observation.tools[0].file!.workspace = 'wrong' }],
    ['RP04', 'expected content mismatch', e => { e.actual_observation.tools[0].file!.expected_sha256 = '0'.repeat(64) }],
    ['RP05', 'missing shell exit code', e => { e.actual_observation.tools[0].shell!.exit_code = null }],
    ['RP05', 'shell nonzero exit', e => { e.actual_observation.tools[0].shell!.exit_code = 1 }],
    ['RP05', 'shell stdout mismatch', e => { e.actual_observation.tools[0].shell!.stdout = safeE2EValue('MINICODE_OK') }],
    ['RP06', 'broken tool-call ID', e => { e.actual_observation.tools[0].tool_call_ref = 'wrong' }],
    ['RP06', 'broken follow-up ID', e => { e.actual_observation.models[1].submitted_tool_results[0].tool_call_ref = 'wrong' }],
    ['RP06', 'broken tool-result body association', e => { e.actual_observation.models[1].submitted_tool_results[0].result = safeE2EValue('42') }],
    ['RP06', 'reversed execution order', e => { e.actual_observation.tools[0].execution_order = 0 }],
  ]
  for (const [scenario, label, change] of mutations) it(`blocks ${scenario}: ${label}, despite Runner PASS`, async () => tamper(scenario, change))
  it('missing or malformed evidence is blocked without backfill', async () => {
    const dir = directoryFor('RP01'), file = path.join(dir, 'evidence.json')
    const content = await readFile(file)
    try {
      await rm(file)
      const missing = await validateRealProviderEvidence(dir)
      assert.equal(missing.formal_acceptance, 'BLOCKED'); assert.equal(missing.evidence_level, 'PARTIALLY_VERIFIABLE')
      await assert.rejects(stat(file), /ENOENT/)
      await writeFile(file, '{broken')
      assert.equal((await validateRealProviderEvidence(dir)).formal_acceptance, 'BLOCKED')
    } finally { await writeFile(file, content) }
  })
  it('shared evidence must resolve the actual source and criterion', async () => {
    const file = path.join(suiteRoot, 'suite.json'), original = await readFile(file, 'utf8')
    const manifest = JSON.parse(original)
    manifest.results.find((r: RealE2EResult) => r.scenario_id === 'RP03').shared_evidence.source_evidence_id = 'wrong'
    try {
      await writeFile(file, JSON.stringify(manifest))
      assert.equal((await validateRealProviderSuite(file)).formal_acceptance, 'BLOCKED')
    } finally { await writeFile(file, original) }
  })
  for (const alteration of ['mode', 'entrypoint', 'cap', 'execution', 'source', 'shared-count', 'missing-scenario'] as const) {
    it(`suite ${alteration} inconsistency fails closed even with valid scenario evidence`, async () => {
      const file = path.join(suiteRoot, 'suite.json'), original = await readFile(file, 'utf8')
      const manifest = JSON.parse(original)
      if (alteration === 'mode') manifest.mode = 'LIVE'
      if (alteration === 'entrypoint') manifest.entrypoint = 'FORMAL_CLI'
      if (alteration === 'cap') manifest.request_cap = 11
      if (alteration === 'execution') manifest.execution_id = 'wrong'
      if (alteration === 'source') manifest.results.find((r: RealE2EResult) => r.scenario_id === 'RP03').execution_id = 'wrong'
      if (alteration === 'shared-count') manifest.results.find((r: RealE2EResult) => r.scenario_id === 'RP03').physical_attempt_count = 1
      if (alteration === 'missing-scenario') manifest.results = manifest.results.filter((r: RealE2EResult) => r.scenario_id !== 'RP05')
      try {
        await writeFile(file, JSON.stringify(manifest))
        assert.equal((await validateRealProviderSuite(file)).formal_acceptance, 'BLOCKED')
      } finally { await writeFile(file, original) }
    })
  }
  it('missing new RP07 evidence cannot use the historical metadata-only fallback', async () => {
    const dir = directoryFor('RP07'), file = path.join(dir, 'evidence.json')
    const original = await readFile(file)
    try {
      await rm(file)
      assert.equal((await validateRealProviderEvidence(dir, 'RP07')).formal_acceptance, 'BLOCKED')
    } finally { await writeFile(file, original) }
  })
  it('independent evidence A does not turn a non-PASS runner outcome into success', async () => {
    const dir = directoryFor('RP01'), file = path.join(dir, 'result.json'), hashesFile = path.join(dir, 'artifact-hashes.json')
    const original = await readFile(file, 'utf8'), hashes = await readFile(hashesFile, 'utf8')
    try {
      const result = JSON.parse(original); result.classification = 'RUNTIME_FAILURE'
      const changed = JSON.stringify(result)
      await writeFile(file, changed); await writeFile(hashesFile, JSON.stringify({ ...JSON.parse(hashes), 'result.json': evidenceHash(changed) }))
      const accepted = await validateRealProviderEvidence(dir)
      assert.equal(accepted.evidence_level, 'INDEPENDENTLY_VERIFIABLE'); assert.equal(accepted.formal_acceptance, 'BLOCKED')
    } finally { await writeFile(file, original); await writeFile(hashesFile, hashes) }
  })
  it('uses allowlisted, bounded payloads; secret-like and arbitrary text is neither retained nor hashed', () => {
    for (const value of ['MINICODE_TEST_SECRET_SENTINEL', 'Bearer fake-token', 'Authorization: fake',
      'private response with unapproved content', '42' + ' '.repeat(1024), 'api_key=fake']) {
      const safe = safeE2EValue(value)
      assert.equal(safe.text, null); assert.equal(safe.sha256, null); assert.equal(safe.status, 'REDACTED')
    }
    assert.equal(safeE2EValue('MINICODE_OK').text, 'MINICODE_OK')
    const collector = new E2EEvidenceCollector({ config: resolveRealE2EConfig(['--offline']), scenario: 'RP01',
      workspace: 'test-workspace', executionId: 'test-run', checkTool: () => ({ schema: false, permission: false }) })
    collector.onEvent({ event_type: 'model_response', turn_index: 0, response: { type: 'assistant', content: 'MINICODE_TEST_SECRET_SENTINEL' } })
    assert.equal(collector.snapshot([]).capture_failures, 1)
    assert.ok(!JSON.stringify(collector.snapshot([])).includes('MINICODE_TEST_SECRET_SENTINEL'))
  })
  it('all persisted files exclude the sentinel and private request/response dumps', async () => {
    const walk = async (directory: string): Promise<void> => {
      for (const e of await readdir(directory, { withFileTypes: true })) {
        if (e.isDirectory()) await walk(path.join(directory, e.name))
        else {
          const text = await readFile(path.join(directory, e.name), 'utf8')
          assert.doesNotMatch(text, /MINICODE_TEST_SECRET_SENTINEL|Authorization:|Bearer\s|model_messages|"raw_sse"/)
        }
      }
    }
    await walk(root)
  })
})

describe('Failure capture and historical compatibility', () => {
  it('stream interruption blocks acceptance and never executes partial tools or later suite scenarios', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'minicode-partial-stream-'))
    try {
      let calls = 0, suiteRoot = ''
      await runRealProviderSuite({ config: resolveRealE2EConfig(['--offline']), outputRoot: root,
        onExecutionRoot: value => { suiteRoot = value }, transportForScenario: scenario => {
          const fixture = createInjectedE2ETransport(scenario)
          return { fetchImpl: async (...args) => { calls++
            return scenario === 'RP02' ? injectedSseResponse([{ choices: [{ delta: { content: 'MINICODE_' }, finish_reason: null }] }], false)
              : fixture.fetchImpl(...args)
          } }
        } })
      assert.equal(calls, 2)
      const manifest = JSON.parse(await readFile(path.join(suiteRoot, 'suite.json'), 'utf8'))
      assert.equal(manifest.results.find((r: RealE2EResult) => r.scenario_id === 'RP02').classification, 'STREAM_INTERRUPTED')
      assert.deepEqual(manifest.not_executed, ['RP04', 'RP05', 'RP06'])
      assert.equal((await validateRealProviderSuite(path.join(suiteRoot, 'suite.json'))).formal_acceptance, 'BLOCKED')
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  it('a secret-bearing or oversized model response cannot become retained formal evidence', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'minicode-secret-evidence-'))
    try {
      for (const content of ['MINICODE_TEST_SECRET_SENTINEL', 'x'.repeat(2048)]) {
        const base = await injectedChatResponse().json() as { choices: Array<{message:{content:string}}> }
        base.choices[0].message.content = content
        const result = await runRealProviderScenario({ config: resolveRealE2EConfig(['--offline']), scenario: 'RP01', outputRoot: root,
          transport: { fetchImpl: async () => new Response(JSON.stringify(base), { status: 200 }) } })
        const dir = path.dirname(result.trace_refs[0])
        assert.equal((await validateRealProviderEvidence(dir)).formal_acceptance, 'BLOCKED')
        for (const name of await readdir(dir)) assert.ok(!(await readFile(path.join(dir, name), 'utf8')).includes(content))
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  it('original Ark evidence remains read-only: seven Runner PASS, six B, RP07 A, formal BLOCKED', async t => {
    const original = path.join(REAL_E2E_OUTPUT_AREA, 'live-executions/live-ark-20261008T064044Z-31ef2d0c')
    if (!(await stat(original).catch(() => null))) { t.skip('Historical execution is external to the source checkout'); return }
    const files: string[] = []
    const walk = async (dir: string) => { for (const e of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name); if (e.isDirectory()) await walk(file); else files.push(file)
    } }
    await walk(original)
    assert.equal(files.length, 29)
    const before = await Promise.all(files.map(async file => evidenceHash(await readFile(file))))
    const manifestPath = files.find(file => /^suite-.*\.json$/.test(path.basename(file)))!
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(manifest.results.filter((r: RealE2EResult) => r.classification === 'PASS').length, 7)
    const acceptance = await validateRealProviderSuite(manifestPath)
    assert.equal(acceptance.formal_acceptance, 'BLOCKED', JSON.stringify(acceptance))
    assert.equal(acceptance.scenarios.length, 7, JSON.stringify(acceptance))
    assert.deepEqual(acceptance.scenarios.map(s => s.evidence_level), [...Array(6).fill('PARTIALLY_VERIFIABLE'), 'INDEPENDENTLY_VERIFIABLE'])
    assert.deepEqual(await Promise.all(files.map(async file => evidenceHash(await readFile(file)))), before)
  })
})
