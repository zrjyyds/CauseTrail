import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { z } from 'zod'
import { parseResponsesUsage } from '../real-agent/responses-usage.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { inspectTokenBudgetJournal } from './trial-token-budget.js'

export const activeDiagnosisVersion = 'causeTrail-C2-1'
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const id = z.string().regex(/^[\w.:-]{1,180}$/)
const hex = z.string().regex(/^[a-f0-9]{64}$/)
const boundedFile = z.string().regex(/^evidence\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/)
const artifact = z.object({ file: boundedFile, sha256: hex }).strict()
export const activeDiagnosisSubject = z.object({ taskId: id, runId: id, attemptId: id }).strict()
type Subject = z.infer<typeof activeDiagnosisSubject>
export const activeDiagnosisProbe = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('MODEL_LEDGER'), source: artifact, role: z.enum(['SUPERVISOR', 'EXECUTOR']), requestId: id }).strict(),
  z.object({ kind: z.literal('FILE_PIN'), source: artifact, expectedSha256: hex }).strict(),
  z.object({ kind: z.literal('LOCAL_TS_IMPORTS'), files: z.array(z.object({
    source: artifact, module: z.string().regex(/^src\/(?:[\w-]+\/)*[\w-]+\.ts$/),
  }).strict()).min(1).max(16) }).strict(),
  z.object({ kind: z.literal('PROCESS_IDENTITY'), source: artifact }).strict(),
  z.object({ kind: z.literal('HTTP_BOUNDARY'), source: artifact }).strict(),
  z.object({ kind: z.literal('RUN_BOUNDARY'), source: artifact }).strict(),
])
type Probe = z.infer<typeof activeDiagnosisProbe>
type CapturedFile = z.infer<typeof artifact>
type Verdict = 'SUPPORTS' | 'REFUTES' | 'INCONCLUSIVE'
export type ActiveFinding = { hypothesis: string; verdict: Verdict; observation: string; sourceSha256: string[] }

export function validateProbeScope(probes: readonly Probe[]) {
  if (probes.length > 6 || new Set(probes.map(probe => probe.kind)).size !== probes.length) throw Error('C2_PROBE_SCOPE_REJECTED')
}

export async function readActiveDiagnosisArtifact(root: string, pin: CapturedFile) {
  const { file, sha256: digest } = artifact.parse(pin)
  const limit = 2 * 1024 * 1024
  const segments = file.split('/')
  let filename = root
  for (const segment of segments) {
    filename = path.join(filename, segment)
    if ((await lstat(filename)).isSymbolicLink()) throw Error('C2_EVIDENCE_LINK_REJECTED')
  }
  if (await realpath(filename) !== filename) throw Error('C2_EVIDENCE_PATH_REJECTED')
  const handle = await open(filename, 'r')
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw Error('C2_EVIDENCE_SIZE_OR_TYPE_REJECTED')
    const buffer = Buffer.alloc(before.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const after = await handle.stat()
    const bytes = buffer.subarray(0, bytesRead)
    if (before.size !== bytesRead || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || sha256(bytes) !== digest) throw Error('C2_EVIDENCE_PIN_REJECTED')
    return bytes
  } finally { await handle.close() }
}

const operation = z.enum(['COMPILE', 'TOOL', 'VALIDATOR', 'CHECKPOINT', 'COORDINATOR', 'PROVIDER', 'LAUNCH'])
const actor = z.object({ sid: z.string().regex(/^S-1-(?:\d+-)*\d+$/), integrityRid: z.number().int().nonnegative(),
  sessionId: z.number().int().nonnegative(), administrator: z.boolean() }).strict()
const identityRecord = activeDiagnosisSubject.extend({ expected: actor, observed: actor.nullable() }).strict()
const networkRecord = activeDiagnosisSubject.extend({ requestId: id,
  phase: z.enum(['BEFORE_DISPATCH', 'AWAITING_HEADERS', 'READING_BODY', 'BODY_RECEIVED']),
  httpStatus: z.number().int().min(100).max(599).nullable(), complete: z.boolean(), rawResponseSha256: hex.nullable(),
}).strict()
const outcomeRecord = activeDiagnosisSubject.extend({ events: z.array(z.object({
  sequence: z.number().int().nonnegative(), stage: operation, outcome: z.enum(['ENTERED','PASSED','REJECTED']),
}).strict()).min(1).max(100), completeThroughStop: z.boolean() }).strict()
function checkSubject(subject: Subject, observed: Subject) {
  if (subject.taskId !== observed.taskId || subject.runId !== observed.runId || subject.attemptId !== observed.attemptId) {
    throw Error('C2_SUBJECT_REJECTED')
  }
}

export async function investigateDiagnosis(root: string, subject: Subject, rawProbes: readonly Probe[]) {
  const probes = z.array(activeDiagnosisProbe).parse(rawProbes)
  activeDiagnosisSubject.parse(subject)
  validateProbeScope(probes)
  const checks: ActiveFinding[] = []
  const confirmed: string[] = []
  const toolTimings: { kind: Probe['kind']; elapsedMs: number }[] = []
  for (const probe of probes) {
    const started = performance.now()
    const sourceSha256 = probe.kind === 'LOCAL_TS_IMPORTS' ? probe.files.map(row => row.source.sha256) : [probe.source.sha256]
    const add = (hypothesis: string, verdict: Verdict, observation: string) => checks.push({ hypothesis, verdict, observation, sourceSha256 })
    if (probe.kind === 'LOCAL_TS_IMPORTS') {
      const modules = new Set(probe.files.map(row => row.module))
      if (modules.size !== probe.files.length) throw Error('C2_DUPLICATE_MODULE')
      let outsideContract = 0
      for (const file of probe.files) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await readActiveDiagnosisArtifact(root, file.source))
        // Inspect imports only. Source code is never loaded as a module.
        const imports = ts.preProcessFile(text, true, false).importedFiles
        outsideContract += imports.filter(item => !/^\.\/[\w/-]+$/.test(item.fileName)
          || !modules.has(path.posix.join(path.posix.dirname(file.module), item.fileName + '.ts'))).length
      }
      add('LOCAL_IMPORT_OUTSIDE_EXTENSIONLESS_PROJECT_CONTRACT', outsideContract ? 'SUPPORTS' : 'REFUTES',
        `${outsideContract} import specifier(s) failed the frozen extensionless local-module rule. This checks the import rule only.`)
    } else {
      const bytes = await readActiveDiagnosisArtifact(root, probe.source)
      if (probe.kind === 'FILE_PIN') {
        const mismatch = probe.source.sha256 !== probe.expectedSha256
        add('FILE_SHA256_MISMATCH', mismatch ? 'SUPPORTS' : 'REFUTES',
          mismatch ? 'Readback bytes differ from the supplied SHA256 contract.' : 'Readback bytes match the supplied SHA256 contract.')
      } else if (probe.kind === 'MODEL_LEDGER') {
        const ledger = bytes.toString('utf8')
        const { state } = inspectTokenBudgetJournal(ledger, subject.taskId, subject.runId)
        const request = state.requests.find(row => row.requestId === probe.requestId && row.role === probe.role && row.attemptId === subject.attemptId)
        if (!request || !request.dispatched) throw Error('C2_REQUEST_BINDING_REJECTED')
        const usage = request.rawUsageDigest && sha256Canonical(request.rawUsage) === request.rawUsageDigest
          ? parseResponsesUsage(request.rawUsage) : undefined
        add('RECORDED_USAGE_UNPARSABLE', usage ? 'REFUTES' : 'INCONCLUSIVE',
          usage ? `Hash-bound recorded Usage parses to ${usage.totalTokens} total tokens.` : 'Retained Usage does not establish whether parsing caused the stop.')
        const exceeds = usage && usage.outputTokens > request.maxOutputTokens
        add('OUTPUT_RESERVATION_EXCEEDED', usage ? exceeds ? 'SUPPORTS' : 'REFUTES' : 'INCONCLUSIVE',
          usage ? `Reported output ${usage.outputTokens}, reservation ${request.maxOutputTokens}.` : 'No hash-bound report for this comparison.')
        const terminal = /#event-(\d+)$/.exec(state.firstError?.evidenceRef ?? '')
        const event = terminal && JSON.parse(ledger.trim().split('\n')[Number(terminal[1]) - 1] ?? 'null')
        const boundRequest = event?.state?.requests?.find((row: typeof request) => row.requestId === request.requestId)
        if (exceeds && state.firstError?.code === 'TRIAL_TOKEN_USAGE_EXCEEDS_RESERVATION' &&
          event?.kind === 'TOKEN_RESERVATION_EXCEEDED' && event?.detail?.requestId === request.requestId
          && boundRequest?.rawUsageDigest === request.rawUsageDigest && boundRequest?.maxOutputTokens === request.maxOutputTokens) {
          confirmed.push('OUTPUT_RESERVATION_EXCEEDED')
        }
        const echo = request.responseModel
        add('RECORDED_MODEL_ECHO_MISMATCH', echo ? echo.requestedModel === echo.observedModel ? 'REFUTES' : 'SUPPORTS' : 'INCONCLUSIVE',
          echo ? 'Compared recorded request selector with recorded response label. Upstream identity is unverified.' : 'No response model echo was retained.')
      } else if (probe.kind === 'PROCESS_IDENTITY') {
        const record = identityRecord.parse(JSON.parse(bytes.toString('utf8')))
        checkSubject(subject, record)
        const differences = record.observed ? (Object.keys(record.expected) as (keyof typeof record.expected)[])
          .filter(key => record.expected[key] !== record.observed?.[key]) : null
        add('PROCESS_IDENTITY_MISMATCH', differences ? differences.length ? 'SUPPORTS' : 'REFUTES' : 'INCONCLUSIVE',
          differences ? `Capture comparison differs on ${differences.join(', ') || 'no fields'}.` : 'No observed actor is recorded.')
      } else if (probe.kind === 'HTTP_BOUNDARY') {
        const record = networkRecord.parse(JSON.parse(bytes.toString('utf8')))
        checkSubject(subject, record)
        const hasHeaders = record.httpStatus !== null
        if (record.complete !== Boolean(record.rawResponseSha256) || record.complete !== (record.phase === 'BODY_RECEIVED')
          || hasHeaders !== (record.phase === 'BODY_RECEIVED' || record.phase === 'READING_BODY')) throw Error('C2_HTTP_CAPTURE_REJECTED')
        add('FAILURE_BEFORE_HTTP_HEADERS', hasHeaders ? 'REFUTES' : 'INCONCLUSIVE',
          hasHeaders ? `HTTP ${record.httpStatus}; phase ${record.phase}.` : 'No retained response headers; delivery and underlying network cause remain unknown.')
      } else {
        const record = outcomeRecord.parse(JSON.parse(bytes.toString('utf8')))
        checkSubject(subject, record)
        if (record.events.some((event, index) => index > 0 && event.sequence <= record.events[index - 1]!.sequence)
          || record.completeThroughStop && record.events.at(-1)?.outcome !== 'REJECTED') throw Error('C2_STAGE_SEQUENCE_REJECTED')
        const rejected = record.events.find(event => event.outcome === 'REJECTED')
        const passed = record.events.filter(event => event.outcome === 'PASSED').at(-1)?.stage
        add('FINAL_COORDINATOR_COMPLETED', record.events.some(event => event.stage === 'COORDINATOR' && event.outcome === 'PASSED')
          ? 'SUPPORTS' : record.completeThroughStop ? 'REFUTES' : 'INCONCLUSIVE',
        `Last observed pass: ${passed ?? 'UNKNOWN'}. First rejection: ${rejected?.stage ?? 'UNKNOWN'}.`)
      }
    }
    toolTimings.push({ kind: probe.kind, elapsedMs: performance.now() - started })
  }
  return { version: activeDiagnosisVersion, checks, toolTimings, confirmed: confirmed.length === 1 ? confirmed[0]! : null,
    status: confirmed.length === 1 ? 'DETERMINISTIC_CONFIRMED' as const : checks.length ? 'NEEDS_HYPOTHESIS' as const : 'EVIDENCE_UNAVAILABLE' as const }
}
