import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, open, readFile, link, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { HistoryStore } from '../web/history-store.js'
import { referenceHash, projectionHash } from '../web/diagnostic-reference-input.js'
import { freezeDiagnosisInput, isRagDiagnosis } from './supervisor-diagnosis-contract.js'
import { diagnosisMessages } from './supervisor-diagnosis-prompt.js'
import { freezeRagDiagnosisInput, loadRagDiagnosisEvidence, ragDiagnosisTarget } from './supervisor-diagnosis-rag-input.js'

export const diagnosisSourceRoot = fileURLToPath(new URL('../../', import.meta.url))
export const diagnosisT0Path = 'causetrail-diagnostic-reference-v1-3446476dfd46438d89d6843f525e36d6/reference-bundle-release/t0/ref-supervisor-01.json'
export const liveDiagnosisConfig = Object.freeze({ provider: 'Yunbay', providerId: 'trial-supervisor', model: 'gpt-6.1-sol',
  protocol: 'openai-responses', role: 'SUPERVISOR', mode: 'DIAGNOSIS', baseUrl: 'https://yunbay.xyz/v1', endpoint: 'https://yunbay.xyz/v1/responses',
  credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY', stream: false, maxPhysicalRequests: 1, concurrency: 1, retries: 0,
  timeoutMs: 150000, maxOutputTokens: 4096, maxInputBytes: 65536, maxInputTokens: 65536, maxResponseBytes: 131072,
  network: { mode: 'HTTP_CONNECT', proxyUrl: 'http://127.0.0.1:7897' }, tools: [], repairPermissions: 'NONE', checkpointApproval: 'FORBIDDEN' })
const ragDiagnosisConfig = Object.freeze({ ...liveDiagnosisConfig, maxInputTokens: null, maxOutputTokens: null, tokenAccounting: 'RECORD_ONLY' })
const ragPostBody = (messages: ReturnType<typeof diagnosisMessages>) => JSON.stringify({ model: ragDiagnosisConfig.model, input: messages, tools: [], stream: false })
const identity = z.string().regex(/^[\w.:-]{1,180}$/)
const sha = z.string().regex(/^[a-f0-9]{64}$/)
export const diagnosisPreparationSchema = z.object({ schemaVersion: z.literal(1), createdAt: z.iso.datetime(),
  repositoryCommit: z.string().regex(/^[a-f0-9]{40}$/),
  taskId: identity, runId: identity, requestId: identity, diagnosisId: identity,
  caseId: z.literal('ref-supervisor-01'), targetTaskId: z.literal('sse-task-e59210fa-a2ba-445a-bbee-35046c841f2d'),
  targetRunId: z.literal('sse-run-2c0bc5b0-5c4e-4a00-a851-e5c1548cf1c3'),
  t0Sha256: sha, inputDigest: sha, messagesSha256: sha, config: z.unknown(), frozenDigest: sha,
  codePins: z.array(z.object({ path: z.string().regex(/^(src\/|scripts\/|web\/src\/|package(?:-lock)?\.json$)/), sha256: sha }).strict()).min(1).max(1500),
  launcherPins: z.array(z.object({ path: z.enum(['PRECHECK_CAUSETRAIL_DIAGNOSIS.ps1', 'LIVE_CAUSETRAIL_DIAGNOSIS.ps1']), sha256: sha }).strict()).length(2),
}).strict()
export type DiagnosisPreparation = z.infer<typeof diagnosisPreparationSchema>
const ragPreparationSchema = diagnosisPreparationSchema.extend({
  sample: z.literal('RAG_A1'), caseId: z.literal(ragDiagnosisTarget.caseId), targetTaskId: z.literal(ragDiagnosisTarget.taskId),
  targetRunId: z.literal(ragDiagnosisTarget.runId), wireInputFileSha256: sha, postBodySha256: sha,
})
type PreparedDiagnosisManifest = DiagnosisPreparation | z.infer<typeof ragPreparationSchema>
export const isSafeDiagnosisAdvice = (value: unknown) => !/(?:[a-z]:\\|\\\\|https?:\/\/|file:|bearer\s|authorization\s*[:=]|token\s*[:=]|-----BEGIN|<\/?(?:script|iframe)|\bsk-|ghp_|eyJ|\b(?:definitely|certainly|proven|confirmed cause)\b|(?:根因|责任|具体结构)(?:已确认|确定为|就是))/i.test(JSON.stringify(value))

export async function writeNewDiagnosisJson(filename: string, value: unknown) {
  const handle = await open(filename, 'wx')
  try { await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync() } finally { await handle.close() }
}
export async function consumeDiagnosisAuthorization(directory: string, manifest: PreparedDiagnosisManifest, approveDigest: string) {
  if (approveDigest !== manifest.frozenDigest) throw new Error('DIAGNOSIS_HUMAN_APPROVAL_REQUIRED')
  await writeNewDiagnosisJson(path.join(directory, 'live-authorization-consumed.json'), { schemaVersion: 1, source: 'EXPLICIT_LOCAL_HUMAN_APPROVAL',
    frozenDigest: manifest.frozenDigest, taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId,
    diagnosisId: manifest.diagnosisId, inputDigest: manifest.inputDigest, config: manifest.config, consumedAt: new Date().toISOString(),
    maxPhysicalRequests: 1, authority: 'MODEL_DIAGNOSIS_ONLY_NO_EXECUTION', replay: 'FORBIDDEN_EVEN_IF_PRE_DISPATCH_FAILURE' })
}
export async function publishDiagnosisJson(directory: string, name: string, value: unknown) {
  const temporary = path.join(directory, `.partial-${randomUUID()}.json`)
  await writeNewDiagnosisJson(temporary, value)
  await link(temporary, path.join(directory, name))
  await unlink(temporary)
}
export async function prepareSupervisorDiagnosis(directory: string, sample: 'RAG_A1' | 'CODING' = 'CODING',
  previousRagInput?: { diagnosisId: string; wireInputFileSha256: string }) {
  if (previousRagInput && sample !== 'RAG_A1') throw new Error('DIAGNOSIS_RAG_PREPARATION_REQUIRED')
  const diagnosisId = previousRagInput ? identity.parse(previousRagInput.diagnosisId) : `diagnosis-${randomUUID()}`
  const store = new HistoryStore(path.resolve(diagnosisSourceRoot, '../outputs'), '')
  const rag = sample === 'RAG_A1' ? await loadRagDiagnosisEvidence() : null
  const raw = rag ? JSON.stringify(rag, null, 2) : await store.readText(store.outputsRoot, diagnosisT0Path)
  const input = rag ? freezeRagDiagnosisInput(rag, diagnosisId) : freezeDiagnosisInput(JSON.parse(raw), diagnosisId)
  if (!rag && (input.payload.caseId !== 'ref-supervisor-01' || input.payload.firstDeterministicFailure !== 'RESPONSES_OUTPUT_INVALID')) throw new Error('DIAGNOSIS_T0_REJECTED')
  const messages = diagnosisMessages(input)
  const preview = JSON.stringify(messages, null, 2)
  if (previousRagInput && referenceHash(preview) !== previousRagInput.wireInputFileSha256) throw new Error('DIAGNOSIS_WIRE_PREVIEW_REJECTED')
  if (Buffer.byteLength(JSON.stringify(messages)) > liveDiagnosisConfig.maxInputBytes) throw new Error('DIAGNOSIS_INPUT_SIZE_REJECTED')
  await mkdir(directory)
  const escapedRoot = diagnosisSourceRoot.replaceAll("'", "''")
  const launcherPins = []
  for (const mode of ['PRECHECK', 'LIVE'] as const) {
    const text = `#requires -Version 7.0\nparam([Parameter(Mandatory=$true)][string]$PreparationDirectory)\n$ErrorActionPreference='Stop'\nSet-Location -LiteralPath '${escapedRoot}'\n${mode === 'LIVE' ? "$frozen = Get-Content -LiteralPath (Join-Path $PreparationDirectory 'frozen-diagnosis.json') -Raw | ConvertFrom-Json\n$expected = 'APPROVE ' + $frozen.requestId + ' ' + $frozen.frozenDigest\nWrite-Host 'Single paid model request; possible charges even on failure; no retry, tools or repair.'\n$answer = Read-Host ('Type exactly: ' + $expected)\nif ($answer -cne $expected) { throw 'DIAGNOSIS_HUMAN_APPROVAL_REQUIRED' }\n" : ''}& node --import tsx scripts/prepare-supervisor-diagnosis-live.ts --mode ${mode} --preparation $PreparationDirectory${mode === 'LIVE' ? ' --approve-digest $frozen.frozenDigest' : ''}\nif ($LASTEXITCODE -ne 0) { throw '${mode}_FAILED_NO_RETRY: inspect new evidence' }\n`
    const name = `${mode}_CAUSETRAIL_DIAGNOSIS.ps1` as 'PRECHECK_CAUSETRAIL_DIAGNOSIS.ps1' | 'LIVE_CAUSETRAIL_DIAGNOSIS.ps1'
    const handle = await open(path.join(directory, name), 'wx')
    try { await handle.writeFile(text); await handle.sync() } finally { await handle.close() }
    launcherPins.push({ path: name, sha256: referenceHash(text) })
  }
  const names = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'scripts', 'web/src', 'package.json', 'package-lock.json'], { cwd: diagnosisSourceRoot, encoding: 'utf8' })
    .trim().split(/\r?\n/).filter(Boolean).sort()
  const codePins = await Promise.all(names.map(async name => ({ path: name, sha256: referenceHash(await readFile(path.join(diagnosisSourceRoot, name))) })))
  const body = { schemaVersion: 1 as const, createdAt: new Date().toISOString(), repositoryCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: diagnosisSourceRoot, encoding: 'utf8' }).trim(), taskId: `diagnosis-task-${randomUUID()}`, runId: `diagnosis-run-${randomUUID()}`,
    requestId: `diagnosis-request-${randomUUID()}`, diagnosisId, caseId: input.payload.caseId,
    targetTaskId: input.payload.taskId, targetRunId: input.payload.runId, t0Sha256: referenceHash(raw), inputDigest: input.inputDigest,
    messagesSha256: projectionHash(messages), config: rag ? ragDiagnosisConfig : liveDiagnosisConfig, codePins, launcherPins }
  const postBody = ragPostBody(messages)
  const prepared = rag ? { ...body, sample: 'RAG_A1' as const, wireInputFileSha256: referenceHash(preview), postBodySha256: referenceHash(postBody) } : body
  const manifest = (rag ? ragPreparationSchema : diagnosisPreparationSchema).parse({ ...prepared, frozenDigest: projectionHash(prepared) })
  const handle = await open(path.join(directory, 't0.json'), 'wx')
  try { await handle.writeFile(raw); await handle.sync() } finally { await handle.close() }
  if (rag) {
    await writeNewDiagnosisJson(path.join(directory, 'wire-input.json'), messages)
    const request = await open(path.join(directory, 'post-body.json'), 'wx')
    try { await request.writeFile(postBody); await request.sync() } finally { await request.close() }
  }
  await writeNewDiagnosisJson(path.join(directory, 'frozen-diagnosis.json'), manifest)
  return manifest
}

export async function checkPreparedDiagnosis(directory: string) {
  const store = new HistoryStore(directory, '')
  const record = await store.read(directory, 'frozen-diagnosis.json')
  const manifest = (record.sample === 'RAG_A1' ? ragPreparationSchema : diagnosisPreparationSchema).parse(record)
  const { frozenDigest, ...body } = manifest
  const config = 'sample' in manifest ? ragDiagnosisConfig : liveDiagnosisConfig
  if (projectionHash(body) !== frozenDigest || projectionHash(manifest.config) !== projectionHash(config)
    || manifest.taskId === manifest.targetTaskId || manifest.runId === manifest.targetRunId
    || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: diagnosisSourceRoot, encoding: 'utf8' }).trim() !== manifest.repositoryCommit) throw new Error('DIAGNOSIS_FREEZE_REJECTED')
  const codeStore = new HistoryStore(diagnosisSourceRoot, '')
  for (const pin of manifest.codePins) {
    if (referenceHash(await codeStore.readText(diagnosisSourceRoot, pin.path)) !== pin.sha256) throw new Error('DIAGNOSIS_CODE_PIN_REJECTED')
  }
  for (const pin of manifest.launcherPins) if (referenceHash(await store.readText(directory, pin.path)) !== pin.sha256) throw new Error('DIAGNOSIS_LAUNCHER_PIN_REJECTED')
  const raw = await store.readText(directory, 't0.json')
  const rag = 'sample' in manifest ? await loadRagDiagnosisEvidence() : null
  const original = rag ? JSON.stringify(rag, null, 2) : await codeStore.readText(path.resolve(diagnosisSourceRoot, '../outputs'), diagnosisT0Path)
  const input = rag ? freezeRagDiagnosisInput(rag, manifest.diagnosisId) : freezeDiagnosisInput(JSON.parse(raw), manifest.diagnosisId)
  if (referenceHash(raw) !== manifest.t0Sha256 || referenceHash(original) !== manifest.t0Sha256 || input.inputDigest !== manifest.inputDigest
    || input.payload.taskId !== manifest.targetTaskId || input.payload.runId !== manifest.targetRunId || input.payload.caseId !== manifest.caseId
    || projectionHash(diagnosisMessages(input)) !== manifest.messagesSha256) throw new Error('DIAGNOSIS_T0_BINDING_REJECTED')
  if ('sample' in manifest) {
    const wire = await store.readText(directory, 'wire-input.json')
    if (referenceHash(wire) !== manifest.wireInputFileSha256 || wire !== JSON.stringify(diagnosisMessages(input), null, 2)) {
      throw new Error('DIAGNOSIS_WIRE_PREVIEW_REJECTED')
    }
    const post = await store.readText(directory, 'post-body.json')
    if (referenceHash(post) !== manifest.postBodySha256 || post !== ragPostBody(diagnosisMessages(input))) throw new Error('DIAGNOSIS_POST_BODY_REJECTED')
  }
  return { manifest, input, config }
}

export async function checkDiagnosisPreparation(directory: string) {
  const { manifest, input } = await checkPreparedDiagnosis(directory)
  if ('sample' in manifest || isRagDiagnosis(input)) throw new Error('DIAGNOSIS_CODING_PREPARATION_REQUIRED')
  return { manifest, input }
}
