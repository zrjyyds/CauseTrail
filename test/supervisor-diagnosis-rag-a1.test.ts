import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, it } from 'node:test'
import { isRagDiagnosis, validateSupervisorDiagnosis } from '../src/multi-agent/supervisor-diagnosis-contract.js'
import { executePreparedDiagnosis } from '../src/multi-agent/supervisor-diagnosis-live-runtime.js'
import { simulatedDiagnosisAnswer } from '../src/multi-agent/supervisor-diagnosis-offline.js'
import { publishRagDiagnosisBytes } from '../src/multi-agent/supervisor-diagnosis-publication.js'
import { checkDiagnosisPreparation, checkPreparedDiagnosis, diagnosisSourceRoot,
  prepareSupervisorDiagnosis } from '../src/multi-agent/supervisor-diagnosis-preparation.js'
import { estimateMessagesTokens } from '../src/utils/token-estimator.js'
import { projectionHash, referenceHash } from '../src/web/diagnostic-reference-input.js'

let root: string
let directory: string
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-rag-a1-'))
  directory = path.join(root, 'prepared')
  await prepareSupervisorDiagnosis(directory, 'RAG_A1')
})
after(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})
async function input() {
  const prepared = await checkPreparedDiagnosis(directory)
  assert.ok(isRagDiagnosis(prepared.input) && 'sample' in prepared.manifest)
  return { input: prepared.input, manifest: prepared.manifest }
}

it('binds one native hybrid row, four indexed chunks, source digests and wire preview', async () => {
  const { input: rag, manifest } = await input()
  const wire = await readFile(path.join(directory, 'wire-input.json'), 'utf8')
  const messages = JSON.parse(wire)
  assert.equal(referenceHash(wire), manifest.wireInputFileSha256)
  assert.equal(projectionHash(messages), manifest.messagesSha256)
  assert.ok(estimateMessagesTokens(messages) < 12000)
  assert.equal(rag.t0.sourceBindings[0].line, 54)
  assert.deepEqual(rag.payload.rag.chunks.map(chunk => chunk.chunk_id),
    ['independent-amd-chunk-133', 'independent-amd-chunk-131', 'independent-amd-chunk-005', 'independent-amd-chunk-100'])
  assert.ok(rag.payload.rag.chunks.every(chunk => referenceHash(chunk.content) === chunk.contentSha256))
  const projected = JSON.parse(messages[1].content).untrustedT0
  assert.equal(projectionHash(projected), rag.inputDigest)
  assert.equal(projected.rag.calls.length, 5)
  assert.equal(projected.evidence.find((item: { id: string }) => item.id === 'rag-retrieval').fields.retrievalLatency, 'UNKNOWN')
  assert.doesNotMatch(wire, /reference_answer|adjudication|scoring_status|exact_answer_prompts|working_dir|\.git/i)
  assert.ok(!wire.includes('D:/') && !wire.includes('D:\\'))
  await assert.rejects(checkDiagnosisPreparation(directory), /DIAGNOSIS_CODING_PREPARATION_REQUIRED/)
})

it('allows the exact wire preview in a read-restricted process and denies the truth and mixed history files', async () => {
  const wire = path.join(directory, 'wire-input.json')
  const exportDir = path.join(root, 'model-export')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(exportDir)
  const exportFile = path.join(exportDir, 'input.json')
  await writeFile(exportFile, await readFile(wire), { flag: 'wx' })
  assert.deepEqual(await readdir(exportDir), ['input.json'])
  const { input: rag } = await input()
  const truth = 'D:/LightRAG-outputs/phase2-minimal-reproduction/financebench-five-mode-eval-v1/manual-adjudication-v1.json'
  const code = `const assert=require('node:assert/strict'),fs=require('node:fs');
  assert.equal(JSON.parse(fs.readFileSync(process.argv[1],'utf8')).length,2);
  for (const target of process.argv.slice(2)) assert.throws(()=>fs.readFileSync(target),{code:'ERR_ACCESS_DENIED'});`
  const child = spawnSync(process.execPath, ['--experimental-permission', `--allow-fs-read=${exportFile}`, '-e', code, exportFile, truth,
    rag.t0.sourceBindings[0].path, path.join(directory, 't0.json')], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
})

it('validates observed facts, stage and source annotations, and excludes repair and root acceptance', async () => {
  const { input: rag } = await input()
  const answer = simulatedDiagnosisAnswer(rag)
  const candidate = { ...answer, hypotheses: [{ id: 'context-budget', status: 'HYPOTHESIS', stage: 'CONTEXT_TRUNCATION',
    description: 'Final selection may have excluded a span needed for the comparison.',
    sourceEvidence: ['rag-source', 'rag-config'], supportingEvidence: ['rag-retrieval'], opposingEvidence: ['rag-chunk-1'],
    missingEvidence: ['Ordered candidate identities.'], verification: 'Compare the same query with only the context budget changed.' }],
    conclusion: { ...answer.conclusion, status: 'HYPOTHESES' } }
  const validated = validateSupervisorDiagnosis(candidate, rag)
  assert.ok(validated.ok && !validated.conflict)
  assert.equal(validated.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(validated.authority, 'NONE_READ_ONLY')
  for (const [change, code] of [
    [{ binding: { ...answer.binding, inputDigest: '0'.repeat(64) } }, 'DIAGNOSIS_BINDING_REJECTED'],
    [{ observations: [{ evidenceId: 'rag-retrieval', field: 'retrievalLatency', value: 0 }] }, 'DIAGNOSIS_FACT_REJECTED'],
    [{ firstFailure: { ...answer.firstFailure, evidenceReferences: ['hidden-truth'] } }, 'DIAGNOSIS_REFERENCE_REJECTED'],
    [{ hypotheses: [{ ...candidate.hypotheses[0], sourceEvidence: ['hidden-truth'] }] }, 'DIAGNOSIS_SCHEMA_REJECTED'],
    [{ executionAuthorized: true }, 'DIAGNOSIS_SCHEMA_REJECTED'],
    [{ repairDirections: [{ hypothesisId: 'context-budget', prerequisite: 'none', suggestion: 'change setting', executionStatus: 'NOT_RUN' }] }, 'DIAGNOSIS_SCHEMA_REJECTED'],
  ] as const) assert.deepEqual(validateSupervisorDiagnosis({ ...candidate, ...change }, rag), { ok: false, code })
})

it('uses the shared Responses runtime offline and freezes request, first output and lifecycle evidence', async () => {
  const code = `globalThis.fetch=async()=>{throw Error('NETWORK_FORBIDDEN')};
  const {executePreparedDiagnosis}=await import('./src/multi-agent/supervisor-diagnosis-live-runtime.ts');
  const result=await executePreparedDiagnosis(process.argv[1],{mode:'PRECHECK'});
  console.log(result.directory);
  if(result.status!=='PASS_OFFLINE_CONTRACT')process.exitCode=1;`
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, directory],
    { cwd: diagnosisSourceRoot, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  const read = async (file: string) => JSON.parse(await readFile(path.join(directory, file), 'utf8'))
  const first = await read('precheck-ready.json')
  const record = await read(first.resultDirectory + '/result.json')
  const dispatch = await read(first.resultDirectory + '/dispatch.json')
  const close = await read(first.resultDirectory + '/lifecycle-close.json')
  const { manifest } = await input()
  assert.equal(projectionHash(record), first.resultSha256)
  assert.equal(dispatch.wireInputDigest, manifest.messagesSha256)
  const post = await readFile(path.join(directory, 'post-body.json'))
  assert.equal(referenceHash(post), manifest.postBodySha256)
  assert.equal(dispatch.postBodySha256, manifest.postBodySha256)
  const body = JSON.parse(post.toString('utf8'))
  assert.equal(body.model, 'gpt-6.1-sol')
  assert.equal(body.stream, false)
  assert.deepEqual(body.tools, [])
  assert.equal(Object.hasOwn(body, 'max_output_tokens'), false)
  assert.equal(record.state.wireInputDigest, dispatch.wireInputDigest)
  assert.equal(record.state.physicalRequests, 1)
  assert.equal(record.state.realModelRequests, 0)
  assert.equal(record.toolsExecuted, 0)
  assert.equal(record.rootAccuracy, 'NOT_SCORABLE')
  assert.equal(record.result.validation.value.conclusion.status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(close.resultPublished, true)
  const next = await executePreparedDiagnosis(directory, { mode: 'PRECHECK', fault: 'HTTP_ERROR' })
  assert.equal(next.status, 'REJECTED')
  assert.deepEqual(await read('precheck-ready.json'), first)
  assert.deepEqual(await read(first.resultDirectory + '/result.json'), record)
  await assert.rejects(executePreparedDiagnosis(directory, { mode: 'LIVE', approveDigest: 'NOT_APPROVED' }), /HUMAN_APPROVAL/)
  await assert.rejects(read('live-authorization-consumed.json'), { code: 'ENOENT' })
})

it('preserves first publication across racing processes, blocked writes and interruption before commit', { timeout: 30000 }, async () => {
  const output = await mkdtemp(path.join(root, 'publication-'))
  const launch = (code: string, ...args: string[]) => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, ...args],
    { cwd: diagnosisSourceRoot, stdio: ['ignore', 'pipe', 'inherit'] })
  const publishCode = `const {publishRagDiagnosisBytes}=await import('./src/multi-agent/supervisor-diagnosis-publication.ts');
  try { await publishRagDiagnosisBytes(process.argv[1],'dispatch.json',Buffer.from(process.argv[2])); }
  catch (error) { if(error.code!=='EEXIST')throw error;process.exitCode=17; }`
  const outcomes = await Promise.all(['one', 'two'].map(value => once(launch(publishCode, output, value), 'exit')))
  assert.deepEqual(outcomes.map(outcome => outcome[0]).sort(), [0, 17])
  const final = path.join(output, 'dispatch.json')
  const winner = await readFile(final, 'utf8')
  const pending = (await readdir(output)).filter(file => file.endsWith('.pending'))
  assert.equal(pending.length, 1)
  assert.deepEqual([winner, await readFile(path.join(output, pending[0]), 'utf8')].sort(), ['one', 'two'])
  await assert.rejects(publishRagDiagnosisBytes(output, 'dispatch.json', Buffer.from('third')), { code: 'EEXIST' })
  assert.equal(await readFile(final, 'utf8'), winner)
  await assert.rejects(publishRagDiagnosisBytes(final, 'blocked.json', Buffer.from('blocked')))

  const interrupted = await mkdtemp(path.join(root, 'interrupted-'))
  const interruptCode = `import {createRequire,syncBuiltinESMExports} from 'node:module';
  const require=createRequire(process.cwd()+'/package.json');
  const hold=()=>{console.log('BEFORE_COMMIT');setInterval(()=>{},1000)};
  if(process.platform==='win32') require('node:child_process').execFile=hold;
  else require('node:fs/promises').link=hold;
  syncBuiltinESMExports();
  const {publishRagDiagnosisBytes}=await import('./src/multi-agent/supervisor-diagnosis-publication.ts');
  await publishRagDiagnosisBytes(process.argv[1],'dispatch.json',Buffer.from('synchronized'));`
  const child = launch(interruptCode, interrupted)
  const exited = once(child, 'exit')
  try {
    // Interrupt after the staged bytes are synchronized and before the commit.
    const marker = await Promise.race([once(child.stdout!, 'data').then(([chunk]) => String(chunk)), exited.then(() => '')])
    assert.match(marker, /BEFORE_COMMIT/)
    await assert.rejects(readFile(path.join(interrupted, 'dispatch.json')), { code: 'ENOENT' })
  } finally { child.kill(); await exited }
  const files = await readdir(interrupted)
  assert.equal(files.length, 1)
  assert.match(files[0], /\.pending$/)
  assert.equal(await readFile(path.join(interrupted, files[0]), 'utf8'), 'synchronized')
})

it('records actual and unknown usage and keeps allowed raw responses across validation failures', { timeout: 90000 }, async () => {
  for (const [fault, status, firstError, usageStatus] of [
    ['OVER_PREVIOUS_LIMIT', 'PASS_OFFLINE_CONTRACT', null, 'PROVIDER_REPORTED'],
    ['USAGE_INVALID', 'PASS_OFFLINE_CONTRACT', null, 'USAGE_UNKNOWN'],
    ['USAGE_MALFORMED', 'PASS_OFFLINE_CONTRACT', null, 'USAGE_UNKNOWN'],
    ['HTTP_ERROR', 'REJECTED', 'DIAGNOSIS_HTTP_REJECTED', 'PROVIDER_REPORTED'],
    ['JSON_INVALID', 'REJECTED', 'DIAGNOSIS_RESPONSE_JSON_REJECTED', 'USAGE_UNKNOWN'],
    ['SCHEMA_INVALID', 'REJECTED', 'DIAGNOSIS_SCHEMA_REJECTED', 'PROVIDER_REPORTED'],
    ['MODEL_INVALID', 'REJECTED', 'DIAGNOSIS_MODEL_ID_REJECTED', 'PROVIDER_REPORTED'],
    ['SECRET_ECHO', 'REJECTED', 'DIAGNOSIS_UNSAFE_RESPONSE', 'USAGE_UNKNOWN'],
  ] as const) {
    const attempt = await executePreparedDiagnosis(directory, { mode: 'PRECHECK', fault })
    assert.equal(attempt.status, status, fault)
    assert.equal(attempt.record?.state.firstError, firstError, fault)
    assert.equal(attempt.record?.state.usageStatus, usageStatus, fault)
    const metadata = JSON.parse(await readFile(path.join(attempt.directory, 'response-evidence.json'), 'utf8'))
    const original = path.join(attempt.directory, 'raw-response.bin')
    if (fault === 'SECRET_ECHO') {
      await assert.rejects(readFile(original), { code: 'ENOENT' })
      assert.equal(metadata.retention, 'SECRET_REJECTED')
      assert.equal(metadata.sha256, null)
      assert.doesNotMatch(JSON.stringify(attempt.record), /OFFLINE_NON_SECRET_PLACEHOLDER/)
    } else {
      const raw = await readFile(original)
      assert.equal(metadata.sha256, referenceHash(raw))
      assert.equal(metadata.sha256, attempt.record?.state.rawResponseSha256)
      assert.equal(metadata.bytes, raw.length)
      if (fault === 'JSON_INVALID') assert.equal(raw.toString(), '{')
    }
    if (fault === 'OVER_PREVIOUS_LIMIT') assert.deepEqual(metadata.usage, { inputTokens: 70000, outputTokens: 4097, totalTokens: 74097 })
    if (usageStatus === 'USAGE_UNKNOWN') assert.equal(metadata.usage, null)
  }
})

it('blocks POST if dispatch cannot publish and fails closed on raw-response write errors', async () => {
  const dispatch = await executePreparedDiagnosis(directory, { mode: 'PRECHECK', persistenceFault: 'DISPATCH_WRITE' })
  assert.equal(dispatch.record?.state.firstError, 'DIAGNOSIS_DISPATCH_EVIDENCE_WRITE_FAILED')
  assert.equal(dispatch.record?.state.physicalRequests, 0)
  assert.equal(dispatch.record?.state.sendOutcome, 'NOT_SENT')
  const raw = await executePreparedDiagnosis(directory, { mode: 'PRECHECK', persistenceFault: 'RAW_RESPONSE_WRITE' })
  assert.equal(raw.status, 'REJECTED')
  assert.equal(raw.record?.state.firstError, 'DIAGNOSIS_RAW_RESPONSE_WRITE_FAILED')
  assert.equal(raw.record?.state.physicalRequests, 1)
  assert.equal(raw.record?.state.rawResponseSha256, null)
})

it('tests LIVE one-shot consumption after a simulated send with unknown outcome, without using a network', async () => {
  const isolated = path.join(root, 'offline-live-branch-fixture')
  const manifest = await prepareSupervisorDiagnosis(isolated, 'RAG_A1')
  const precheck = await executePreparedDiagnosis(isolated, { mode: 'PRECHECK' })
  assert.equal(precheck.status, 'PASS_OFFLINE_CONTRACT')
  const code = `import assert from 'node:assert/strict';
  let sends=0;
  globalThis.fetch=async()=>{sends++;throw new DOMException('fixture timeout after attempted send','AbortError')};
  const {executePreparedDiagnosis}=await import('./src/multi-agent/supervisor-diagnosis-live-runtime.ts');
  const options={mode:'LIVE',approveDigest:process.argv[2]};
  const attempt=await executePreparedDiagnosis(process.argv[1],options);
  assert.equal(attempt.status,'REJECTED');
  assert.equal(attempt.record.state.sendOutcome,'UNKNOWN_AFTER_DISPATCH');
  assert.equal(attempt.record.state.physicalRequests,1);
  await assert.rejects(executePreparedDiagnosis(process.argv[1],options),{code:'EEXIST'});
  assert.equal(sends,1);`
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, isolated, manifest.frozenDigest],
    { cwd: diagnosisSourceRoot, encoding: 'utf8', env: { ...process.env, MINICODE_SUPERVISOR_API_KEY: 'OFFLINE_TEST_ONLY' }, timeout: 20000 })
  assert.equal(child.status, 0, child.stderr)
})

it('fails before dispatch when the approved wire preview changes', async () => {
  const file = path.join(directory, 'wire-input.json')
  const raw = await readFile(file)
  try {
    await writeFile(file, '{}')
    await assert.rejects(executePreparedDiagnosis(directory, { mode: 'PRECHECK' }), /DIAGNOSIS_WIRE_PREVIEW_REJECTED/)
  } finally {
    await writeFile(file, raw)
  }
})
