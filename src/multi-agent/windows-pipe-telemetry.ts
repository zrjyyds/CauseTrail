export type PipeDiagnosticContext = Readonly<{ taskId: string; runId: string; requestId: string }>
export type PipeDiagnosticEvent = PipeDiagnosticContext & Readonly<{
  timestamp: string; phase: string; processId: number; helperPid?: number; exitCode?: number | null
  signal?: string | null; errorType?: string; errorCode?: string; hresult?: number; nativeCode?: number
  operation?: 'REQUEST' | 'RESULT' | 'OTHER'; bytes?: number
}>
export type PipeTelemetry = Readonly<{ context: PipeDiagnosticContext; emit: (event: PipeDiagnosticEvent) => void }>
const codes = new Set(['EACCES', 'ENOENT', 'EPIPE', 'EPERM', 'ECONNRESET', 'ENOTCONN', 'EINVAL', 'PIPE_NATIVE_FAILED', 'PIPE_NATIVE_CLIENT_REJECTED',
  'PIPE_NAME_REJECTED', 'IPC_FRAME_TOO_LARGE', 'PIPE_SECURITY_READ_FAILED', 'PIPE_DACL_REJECTED', 'PIPE_IMPERSONATION_FAILED',
  'PIPE_PEER_IDENTITY_REJECTED', 'REVIEWER_PROCESS_SID_REJECTED', 'PIPE_DACL_BUILD_FAILED', 'PIPE_CREATE_FAILED',
  'PIPE_UNAVAILABLE', 'PIPE_CONNECT_DENIED', 'IPC_FRAME_REJECTED',
  'CODING_V2_ISOLATED_WORKSPACE_REQUIRED', 'CODING_ISOLATED_TEMP_WORKSPACE_REQUIRED',
  'CODING_V2_PATH_REDIRECTED', 'CODING_V2_WINDOWS_REPARSE_BOUNDARY_REJECTED',
  'CODING_V2_WINDOWS_REPARSE_CHECK_ENOENT', 'CODING_V2_WINDOWS_REPARSE_CHECK_EACCES', 'CODING_V2_WINDOWS_REPARSE_CHECK_EPERM',
  'CODING_V2_WINDOWS_REPARSE_CHECK_ETIMEDOUT', 'CODING_V2_WINDOWS_REPARSE_CHECK_ENOBUFS', 'CODING_V2_WINDOWS_REPARSE_CHECK_FAILED',
  'WINDOWS_VALIDATOR_IDENTITY_OR_REPLAY_REJECTED', 'WINDOWS_VALIDATOR_RESULT_BINDING_REJECTED',
  'WINDOWS_VALIDATOR_RESULT_REJECTED', 'WINDOWS_VALIDATOR_REQUEST_ALREADY_ISSUED', 'WORKER_RESULT_REQUIRED',
  'CONTROLLER_OS_TOKEN_REQUIRED', 'WORKER_SNAPSHOT_BINDING_REJECTED', 'WORKER_TAMPER_NOT_REJECTED',
  'CONTROLLER_RESULT_NOT_CONSUMED', 'IPC_TIMEOUT', 'PIPE_NATIVE_STARTUP_TIMEOUT', 'CODING_V2_SCOPE_INCONSISTENT',
  'CONTROLLER_WORKER_NODE_PATH_MISMATCH', 'WINDOWS_VALIDATOR_EXIT_RECORD_REJECTED',
  'VALIDATOR_ATTEMPT_CONTRACT_MISMATCH', 'VALIDATOR_AUTHORIZATION_REJECTED', 'VALIDATOR_BUDGET_OR_STATE_REJECTED',
  'VALIDATOR_CONTRACT_MISMATCH', 'VALIDATOR_DIFF_REJECTED', 'VALIDATOR_EVIDENCE_IDENTITY_REJECTED', 'VALIDATOR_EVIDENCE_MISSING',
  'VALIDATOR_FILE_MISSING', 'VALIDATOR_FINAL_REJECTED', 'VALIDATOR_INPUT_SNAPSHOT_DIGEST_REJECTED', 'VALIDATOR_PATH_REDIRECTED',
  'VALIDATOR_REPLAY_REJECTED', 'VALIDATOR_SNAPSHOTS_REJECTED', 'VALIDATOR_TEST_OUTPUT_CONTRACT_MISMATCH', 'VALIDATOR_TEST_REJECTED',
  'APPROVED_DISPATCH_BINDING_OR_REPLAY', 'APPROVED_DISPATCH_COMMAND_MISMATCH', 'APPROVED_DISPATCH_SNAPSHOT_REQUIRED',
  'APPROVED_DISPATCH_SNAPSHOT_INVALID', 'APPROVED_DISPATCH_SNAPSHOT_MISMATCH', 'APPROVED_DISPATCH_DIGEST_MISMATCH',
  'APPROVED_DISPATCH_AUTHORIZATION_MISMATCH', 'CODING_EXECUTION_APPROVED_APPLICATION_REQUIRED',
  'CODING_EXECUTION_APPLICATION_ALREADY_BOUND', 'VALIDATOR_APPROVED_DISPATCH_MISMATCH',
  'VALIDATOR_UNAPPROVED_DIRECTORY', 'VALIDATOR_UNAPPROVED_FILE', 'VALIDATOR_UNTRUSTED_INPUT', 'VALIDATOR_WORKSPACE_REDIRECTED'])
export function safePipeError(error: unknown): Pick<PipeDiagnosticEvent, 'errorType' | 'errorCode'> {
  try {
  const value = error as { name?: unknown; message?: unknown; code?: unknown } | null
  const errorType = ['Error', 'TypeError', 'SyntaxError', 'RangeError', 'DataCloneError'].includes(String(value?.name)) ? String(value?.name) : 'REDACTED_ERROR_TYPE'
  let candidate = typeof value?.code === 'string' ? value.code : typeof value?.message === 'string'
    && value.message.startsWith('PIPE_NATIVE_CLIENT_REJECTED:') ? 'PIPE_NATIVE_CLIENT_REJECTED' : typeof value?.message === 'string'
    && value.message.startsWith('PIPE_NATIVE_FAILED:') ? 'PIPE_NATIVE_FAILED' : value?.message
  if (typeof candidate === 'string' && candidate.length <= 8192 && candidate.startsWith('[')) {
    try {
      const issues: unknown = JSON.parse(candidate)
      if (Array.isArray(issues) && issues.some(issue => issue?.code === 'custom' && issue?.message === 'CODING_V2_SCOPE_INCONSISTENT')) candidate = 'CODING_V2_SCOPE_INCONSISTENT'
    } catch { }
  }
  return { errorType, errorCode: typeof candidate === 'string' && codes.has(candidate) ? candidate : 'REDACTED_ERROR_CODE' }
  } catch { return { errorType: 'REDACTED_ERROR_TYPE', errorCode: 'REDACTED_ERROR_CODE' } }
}
export function emitPipeDiagnostic(telemetry: PipeTelemetry | undefined, phase: string,
  detail: Partial<Omit<PipeDiagnosticEvent, keyof PipeDiagnosticContext | 'timestamp' | 'phase' | 'processId'>> = {}) {
  if (!telemetry) return
  try {
    telemetry.emit(Object.freeze({ taskId: telemetry.context.taskId, runId: telemetry.context.runId, requestId: telemetry.context.requestId,
      timestamp: new Date().toISOString(), phase, processId: process.pid, helperPid: detail.helperPid,
      exitCode: detail.exitCode, signal: detail.signal, errorType: detail.errorType, errorCode: detail.errorCode,
      hresult: detail.hresult, nativeCode: detail.nativeCode, operation: detail.operation, bytes: detail.bytes }))
  } catch { }
}
export function nativePipeDiagnostic(telemetry: PipeTelemetry | undefined, line: string, helperPid: number | undefined) {
  const fields = line.split('\t')
  if ((fields.length === 6 || fields.length === 7) && fields[0] === 'MCPIPE' && /^[A-Z_]{1,64}$/.test(fields[1])
    && Number(fields[2]) === helperPid && /^(?:NONE|System\.(?:[A-Za-z]+\.)*[A-Za-z0-9]*Exception)$/.test(fields[3])
    && /^-?\d+$/.test(fields[4]) && /^(?:-|-?\d+)$/.test(fields[5])) {
    emitPipeDiagnostic(telemetry, 'NATIVE_' + fields[1], { helperPid, errorType: fields[3], hresult: Number(fields[4]),
      ...(fields.length === 7 && codes.has(fields[6]) ? { errorCode: fields[6] } : {}),
      ...(fields[5] === '-' ? {} : { nativeCode: Number(fields[5]) }) })
  } else emitPipeDiagnostic(telemetry, 'NATIVE_STDERR_REDACTED', { helperPid, bytes: Buffer.byteLength(line) })
}
export function pipeOperation(body: string): 'REQUEST' | 'RESULT' | 'OTHER' {
  try { const value = JSON.parse(body); return value?.operation === 'REQUEST' || value?.operation === 'RESULT' ? value.operation : 'OTHER' }
  catch { return 'OTHER' }
}
