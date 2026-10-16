import process from 'node:process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LiveAProductionResult } from './live-a-production-bootstrap.js'

type Start = (mode: 'LIVE_A_ONE_SHOT') => Promise<LiveAProductionResult>
const missing = 'NOT_OBSERVED' as const
const usage = 'npm run live-a:production -- LIVE_A_ONE_SHOT'

function member<const T extends readonly string[]>(value: unknown, allowed: T): T[number] | typeof missing {
  return typeof value === 'string' && allowed.includes(value) ? value : missing
}
const flag = (value: unknown) => typeof value === 'boolean' ? value : missing
const count = (value: unknown) => value === 0 || value === 1 ? value : missing

const httpStatus = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null

// code is an open string in the core contract. Never echo unrecognized text.
const safeCodes = ['NETWORK_DISABLED', 'LIVE_A_PRODUCTION_BLOCKED', 'LIVE_A_PROTOCOL_AND_PLAN_ACCEPTED',
  'LIVE_A_CREDENTIAL_UNAVAILABLE', 'LIVE_A_FAILED', 'ACCOUNTING_EXCEEDED', 'HTTP_TIMEOUT',
  'TASK_CANCELLED', 'TASK_DEADLINE_EXCEEDED', 'AUTHORIZATION_REVOKED', 'SIZE_LIMIT_EXCEEDED',
  'AUTHENTICATION_ERROR', 'BASELINE_BINDING_MISMATCH', 'EMPTY_PLAN_RESPONSE',
  'FINAL_TEXT_REQUIRED', 'INVALID_PLAN_ENVELOPE', 'INVALID_REQUEST_ERROR',
  'LIVE_A_AUTHORITY_REQUIRED', 'LIVE_A_AUTHORITY_SUBSCRIPTION_REQUIRED', 'LIVE_A_AUTHORIZATION_ALREADY_ISSUED',
  'LIVE_A_AUTHORIZATION_TERMINATED', 'LIVE_A_BODY_BYTES_REJECTED', 'LIVE_A_BUDGET_BINDING_REJECTED',
  'LIVE_A_CANCELLED_BEFORE_SEND', 'LIVE_A_CREDENTIAL_REJECTED', 'LIVE_A_DESTINATION_REJECTED',
  'LIVE_A_DISCLOSURE_INVALID', 'LIVE_A_HEADERS_REJECTED', 'LIVE_A_INPUT_ESTIMATE_EXCEEDED',
  'LIVE_A_NOT_DISPATCHED', 'LIVE_A_PAYLOAD_REJECTED', 'LIVE_A_PHYSICAL_ADMISSION_REQUIRED',
  'LIVE_A_PROCESSING_FAILED', 'LIVE_A_REQUEST_IDENTITY_REJECTED', 'LIVE_A_REQUEST_REJECTED',
  'LIVE_A_TRANSPORT_FAILED', 'LIVE_A_USER_AUTHORIZATION_CHANGED', 'LIVE_A_USER_AUTHORIZATION_CONSUMED',
  'LIVE_A_USER_AUTHORIZATION_CONSUME_FAILED', 'LIVE_A_USER_AUTHORIZATION_INVALID', 'LIVE_A_USE_AUTHORIZED_HOST',
  'PLANNING_ALREADY_IN_PROGRESS', 'PLANNING_INFRASTRUCTURE_FAILED', 'PLANNING_RUNTIME_FAILED',
  'PLAN_DEPENDENCY_CYCLE', 'PLAN_DUPLICATE_STEP_ID', 'PLAN_FORBIDDEN_TOOL',
  'PLAN_OUTPUT_TOO_LARGE', 'PLAN_SCHEMA_INVALID', 'PLAN_TOO_MANY_STEPS',
  'PLAN_UNKNOWN_DEPENDENCY', 'PLAN_UNKNOWN_TOOL', 'PROVIDER_HTTP_FAILURE',
  'PROVIDER_PROTOCOL_ERROR', 'PROVIDER_RESPONSE_FAILED', 'PROVIDER_RESPONSE_INCOMPLETE',
  'RATE_LIMIT_ERROR', 'RAW_MODEL_MISMATCH', 'RAW_RESPONSE_BODY_MISSING',
  'RAW_RESPONSE_CHUNK_INVALID', 'RAW_RESPONSE_ENCODING_OR_JSON_INVALID', 'RAW_RESPONSE_READ_FAILED',
  'RAW_RESPONSE_TOO_LARGE', 'RAW_USAGE_INVALID_OR_PARTIAL', 'RESOURCE_SCOPE_MISMATCH',
  'RESOURCE_TARGET_MISMATCH', 'RESPONSES_NOT_COMPLETED', 'RESPONSES_PROVIDER_REQUIRED',
  'STEP_ATTEMPT_LIMIT_EXCEEDED', 'SUPERVISOR_ROLE_REQUIRED',
  'SUPERVISOR_ROUTE_UNAVAILABLE', 'SUPERVISOR_TEXT_EMPTY', 'SUPERVISOR_TEXT_ONLY_INVALID',
  'INVALID_PLANNING_INPUT', 'IDENTITY_MISMATCH', 'BUDGET_REQUIRED', 'BUDGET_GRANT_MISMATCH',
  'DUPLICATE_CONTRACT_ID', 'ROUTER_NOT_CONFIGURED', 'BudgetExceeded', 'BudgetReconciliationRequired',
  'RuntimeInvocationPreDispatchError', 'RuntimeInvocationDispatchError', 'RuntimeInvocationAmbiguousError',
  'LIVE_A_TRANSPORT_CLOSED', 'LIVE_A_SESSION_MISMATCH', 'LIVE_A_TRANSPORT_ALREADY_USED',
  'LIVE_A_DEPENDENCIES_REQUIRED', 'LIVE_A_TRANSPORT_BINDING_INVALID',
  'LIVE_A_TRANSPORT_REQUEST_REJECTED', 'LIVE_A_TRANSPORT_HEADERS_REJECTED',
] as const

const startProduction: Start = async mode => {
  const { startLiveAProduction } = await import('./live-a-production-entry.js')
  return startLiveAProduction(mode)
}

/** No terminal ownership, environment lookup, approval input or retry belongs here. */
export async function runLiveAProductionCli(args: readonly string[], start: Start = startProduction) {
  if (args.length !== 1 || args[0] !== 'LIVE_A_ONE_SHOT') {
    return Object.freeze({ exitCode: 64, classification: args.length ? 'CLI_ARGUMENT_REJECTED' : 'CLI_USAGE', usage })
  }
  try {
    const result = await start('LIVE_A_ONE_SHOT')
    const query = result.observation
    const observation = result.result?.observation
    const status = member(result.status, ['PREFLIGHT_ONLY', 'BLOCKED', 'COMPLETED', 'FAILED'])
    const nativeFetchInvoked = flag(query?.transport.nativeFetchInvoked)
    const physicalSends = count(observation?.physicalSends)
    const planningValidated = flag(result.result?.planningValidated)
    const completed = status === 'COMPLETED' && planningValidated === true
    // A bare BLOCKED return carries no transport snapshot; keep its outcome unknown.
    const blocked = status === 'BLOCKED' && nativeFetchInvoked === false && physicalSends === 0
    const exitCode = completed ? 0 : blocked ? 2 : 1
    const summary = Object.freeze({
      exitCode, classification: completed ? 'COMPLETED' : blocked ? 'SESSION_BLOCKED' : 'FAILED_OR_UNKNOWN',
      status, code: member(result.code, safeCodes),
      consentState: member(query?.authorization.state,
        ['PREPARED', 'DISPLAYED', 'APPROVED', 'CONSUMED', 'CANCELLED', 'EXPIRED', 'REVOKED']),
      approvalConsumed: flag(query?.authorization.consumed),
      licenseState: member(query?.run?.license.state, ['UNUSED', 'CONSUMED', 'REVOKED', 'EXPIRED']),
      controlledCalls: count(query?.transport.controlledCalls), nativeFetchInvoked, physicalSends, planningValidated,
      httpStatus: httpStatus(observation?.transport.httpStatus),
      responseBody: member(observation?.transport.responseBody, ['NOT_STARTED', 'PENDING', 'SUCCEEDED', 'FAILED']),
      underlyingFetch: member(observation?.transport.underlyingFetch,
        ['NOT_CALLED', 'PENDING', 'FULFILLED', 'REJECTED', 'THREW_SYNCHRONOUSLY']),
      remote: member(observation?.transport.remote, ['REMOTE_COMPLETION_UNKNOWN']),
      accounting: member(observation?.accounting, ['BUDGET_SETTLEMENT_COMPLETED', 'ACCOUNTING_UNCERTAIN']),
      failureStage: member(observation?.failure?.stage,
        ['PRE_SEND', 'FETCH', 'HTTP_STATUS', 'RESPONSE_BODY', 'RESPONSE_PROTOCOL', 'SUPERVISOR_PLAN', 'POST_RESPONSE']),
      failureCause: member(observation?.failure?.cause,
        ['HTTP_TIMEOUT', 'TASK_CANCELLED', 'TASK_DEADLINE_EXCEEDED', 'AUTHORIZATION_REVOKED', 'TRANSPORT_FAILURE', 'UNKNOWN']),
    })
    // Finish trusted scalar reads first; optional diagnostics cannot erase that snapshot.
    let cause: unknown
    try { cause = observation?.planParseCause } catch { /* No exception object crosses this boundary. */ }
    return Object.freeze({ ...summary, planParseCause: member(cause,
      ['MODEL_JSON_INVALID', 'ENVELOPE_SCHEMA_INVALID', 'TASKPLAN_PARSE_INVALID', 'UNKNOWN']) })
  } catch {
    // Includes unexpected result shapes/getters. Do not inspect the thrown value.
    return Object.freeze({ exitCode: 1, classification: 'CLI_EXCEPTION', code: 'CLI_EXECUTION_FAILED',
      remote: 'UNKNOWN', nativeFetchInvoked: missing })
  }
}

// Import is inert. Only executing this file as the foreground entry runs the CLI.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const summary = await runLiveAProductionCli(process.argv.slice(2))
    process.exitCode = summary.exitCode
    process.stdout.once('error', () => { process.exitCode = 1 })
    process.stdout.write(`${JSON.stringify(summary)}\n`)
  } catch {
    // Output failure must not cause a second write, raw error report or production retry.
    process.exitCode = 1
  }
}
