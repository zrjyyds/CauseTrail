import ts from 'typescript'
import { z } from 'zod'
import { readActiveDiagnosisArtifact, type ActiveFinding } from './active-diagnosis.js'

export const captureProbeInput = z.object({
  file: z.string().regex(/^evidence\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(['STRUCTURED', 'TRANSCRIPT', 'SOURCE']),
  label: z.string().regex(/^[\w.-]{1,160}$/),
}).strict()
type Input = z.infer<typeof captureProbeInput>
export type CapturedObservation = Input & { bytes: Buffer }
type JsonObject = Record<string, unknown>
const record = (value: unknown): JsonObject | null => typeof value === 'object' && value !== null && !Array.isArray(value)
  ? value as JsonObject : null
const number = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const text = (bytes: Buffer) => bytes[0] === 0xff && bytes[1] === 0xfe ? new TextDecoder('utf-16le').decode(bytes)
  : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
const parser = (value: string): JsonObject | null => { try { return record(JSON.parse(value)) } catch { return null } }
const publicFailure = ['FAIL', 'FAILED', 'BLOCKED', 'BLOCKED_STOP_NO_RETRY', 'NOT_COMPLETED', 'RESPONSE_REJECTED']
const esbuildCjs = /(?:^|[\\/\s])([\w.-]+\.ts):(\d+):\d+: ERROR: Top-level await is currently not supported with the "cjs" output format/m

/** Parse frozen observations. It never executes their source, argv or diagnostic text. */
export function checkCapturedObservations(observations: readonly CapturedObservation[]) {
  const started = performance.now()
  const checks: ActiveFinding[] = []
  const confirmed: { root: string; method: 'DIRECT' | 'ACTIVE'; sourceSha256: string[] }[] = []
  const inputs = observations.flatMap(row => {
    try { return [{ ...row, decoded: text(row.bytes) }] } catch { return [] }
  })
  const structured = inputs.flatMap(row => {
    const value = row.kind === 'STRUCTURED' ? parser(row.decoded) : null
    return value ? [{ row, value }] : []
  })
  const transcripts = inputs.filter(row => row.kind === 'TRANSCRIPT')
  const exitValues = ['exitCode', 'actualExitCode', 'osExitCode', 'launcherExitCode', 'launcherExit', 'rootOsExitCode']
  const add = (hypothesis: string, verdict: ActiveFinding['verdict'], observation: string,
    rows: readonly CapturedObservation[], method?: 'DIRECT' | 'ACTIVE') => {
    const sourceSha256 = [...new Set(rows.map(row => row.sha256))]
    if (checks.some(item => item.hypothesis === hypothesis && item.verdict === verdict && item.sourceSha256.join() === sourceSha256.join())) return
    checks.push({ hypothesis, verdict, observation, sourceSha256 })
    if (method) confirmed.push({ root: hypothesis, method, sourceSha256 })
  }

  for (const { row, value } of structured) {
    // The command is used only to corroborate the historical parser's rejection.
    if (Array.isArray(value.argv) && value.argv.every(arg => typeof arg === 'string') && value.exitCode === 125
      && typeof value.stderr === 'string' && /invalid field ['"]rw['"] must be a key=value pair/.test(value.stderr)) {
      const argv = value.argv as string[]
      if (argv.some((arg, i) => arg === '--mount' && argv[i + 1]?.split(',').includes('rw'))) {
        add('DOCKER_MOUNT_OPTION_REJECTED_BY_CLI', 'SUPPORTS', 'Captured create arguments and exit 125 show the bare mount field rejected by the CLI.', [row], 'DIRECT')
      }
    }

    const exit = exitValues.map(key => value[key]).find(number)
    if (exit !== undefined && (value.captureComplete === true || value.rootExited === true)) {
      if (exit !== 0) add('CAPTURED_PROCESS_EXITED_SUCCESSFULLY', 'REFUTES', 'The captured process returned a nonzero exit code.', [row])
      if (value.resultPublished === false) add('FAILED_CHILD_PUBLISHED_A_RESULT', 'REFUTES', 'The completed process capture reports that no result was published.', [row])
    }
    if (number(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 && number(value.sends) && value.sends === 1) {
      add('FAILURE_BEFORE_HTTP_HEADERS', 'REFUTES', `A single recorded response reached HTTP ${value.httpStatus} headers.`, [row])
      if (digest(value.rawSha256) && observations.some(item => item.sha256 === value.rawSha256)) {
        add('PROVIDER_BODY_WAS_UNAVAILABLE', 'REFUTES', 'The exact response bytes are present by the recorded digest.', [row,
          observations.find(item => item.sha256 === value.rawSha256)!])
      }
    }
    if (typeof value.state === 'string' && publicFailure.includes(value.state) &&
      (value.stage === 'terminal' || value.captureComplete === true) ||
      typeof value.status === 'string' && publicFailure.includes(value.status) && value.captureComplete === true) {
      if (value.formalAcceptance === 'NOT_VERIFIED' || value.resultPublished === false || value.failedStage === 'execute') {
        add('ACCEPTED_TERMINAL_WAS_RECORDED', 'REFUTES', 'The captured terminal stopped without a published independent acceptance.', [row])
      }
    }
  }

  const nativeFailures = structured.filter(item => exitValues.some(key => number(item.value[key]) && item.value[key] !== 0))
  for (const source of [...transcripts, ...structured.flatMap(({ row, value }) => {
    const lines = ['firstError', 'error', 'stderr', 'launcherStderr'].flatMap(key => typeof value[key] === 'string' ? [value[key]] : [])
    return lines.length ? [{ ...row, decoded: lines.join('\n') }] : []
  })]) {
    const match = esbuildCjs.exec(source.decoded)
    if (match) {
      const module = inputs.find(item => item.kind === 'SOURCE' && item.label === match[1])
      if (module) {
        const parsed = ts.createSourceFile(module.label, module.decoded, ts.ScriptTarget.Latest, true)
        let topLevelAwait = false
        const visit = (node: ts.Node) => {
          if (ts.isFunctionLike(node)) return
          if (ts.isAwaitExpression(node) && parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1 === Number(match[2])) topLevelAwait = true
          ts.forEachChild(node, visit)
        }
        visit(parsed)
        if (topLevelAwait) add('CJS_TRANSFORM_REJECTS_TOP_LEVEL_AWAIT', 'SUPPORTS',
          'The transform diagnostic identifies CJS output, and the frozen source has a top-level await at the recorded line.',
          [source, module], 'ACTIVE')
      }
    }
    const linkedFailure = nativeFailures.find(item => item.row.sha256 === source.sha256 || item.value.stderrSha256 === source.sha256)
    const nativeFailure = linkedFailure ?? nativeFailures[0]
    if (!nativeFailure) continue
    const direct = linkedFailure ? 'DIRECT' : undefined
    if (/(?:Cannot find a parameter that matches parameter name|找不到与参数名称).{0,120}/i.test(source.decoded)) {
      add('SHELL_PARAMETER_NOT_RECOGNIZED', 'SUPPORTS', 'The shell binder rejected a supplied parameter name in the failed invocation.',
        [source, nativeFailure.row], direct)
    }
    if (/ParameterBindingArgumentTransformationException/i.test(source.decoded)
      && /(?:cannot convert|无法将).{0,140}(?:to|转换).{0,100}(?:System\.|类型)/i.test(source.decoded)) {
      add('SHELL_ARGUMENT_TYPE_CONVERSION_REJECTED', 'SUPPORTS', 'The captured native binder exception identifies an argument conversion failure.',
        [source, nativeFailure.row], direct)
    }
    if (/['"][\w.]+['"] is a ReadOnly property\./i.test(source.decoded)) {
      add('SHELL_ASSIGNMENT_TARGET_READ_ONLY', 'SUPPORTS', 'The failure-time exception identifies a write to a read-only property.',
        [source, nativeFailure.row], direct)
    }
    if (/utf8NoBOM/i.test(source.decoded) && /FileSystemCmdletProviderEncoding/.test(source.decoded)) {
      add('SHELL_ENCODING_ARGUMENT_OUTSIDE_DOMAIN', 'SUPPORTS', 'The captured encoding parameter rejected this value for the native enumeration.',
        [source, nativeFailure.row], direct)
    }
    if (/error TS2307: Cannot find module ['"]node:/.test(source.decoded)) {
      add('NODE_TYPESCRIPT_DECLARATIONS_UNRESOLVED', 'SUPPORTS', 'The bound TypeScript invocation could not resolve Node module declarations. The environment cause remains open.',
        [source, nativeFailure.row])
    }
  }

  for (const { row, value } of structured) {
    if (typeof value.scriptStackTrace !== 'string' || typeof value.firstError !== 'string' ||
      row.bytes[0] !== 0x7b || !row.decoded.includes('\uFFFD') && row.bytes.every(byte => byte < 128)) continue
    // Check the same captured bytes under two decoders; this does not identify the original decoder.
    let alternative = false
    try { alternative = parser(new TextDecoder('gb18030', { fatal: true }).decode(row.bytes)) !== null } catch { /* invalid alternate text */ }
    if (!alternative) add('RETAINED_JSON_FORM_IS_ENCODING_SENSITIVE', 'SUPPORTS',
      'The exact captured JSON validates under UTF-8 and fails under GB18030. Original decoder selection still needs proof.', [row])
  }

  const roots = [...new Set(confirmed.map(row => row.root))]
  return { checks, confirmed: roots.length === 1 ? confirmed[0]! : null,
    confirmedMechanisms: confirmed, sourcesExamined: observations.length, structuredSources: structured.length,
    elapsedMs: performance.now() - started }
}

export async function investigateCapturedArtifacts(root: string, entries: readonly Input[]) {
  const plan = z.array(captureProbeInput).max(16).parse(entries)
  if (new Set(plan.map(row => row.file)).size !== plan.length) throw new Error('C2_CAPTURE_DUPLICATE_FILE')
  const started = performance.now()
  const bytes = await Promise.all(plan.map(async row => ({
    ...row, bytes: await readActiveDiagnosisArtifact(root, { file: row.file, sha256: row.sha256 }),
  })))
  return { ...checkCapturedObservations(bytes), elapsedMs: performance.now() - started }
}
