import { z } from 'zod'
import type { ResponsesProtocolEvent } from '../real-agent/responses-stream.js'
import { faultExecutionSchema, versionObservationSchema, trialVersionScopeSchema, type FaultExecution } from './fault-context.js'

const identity = z.string().regex(/^[\w.:-]{1,180}$/).refine(value => !/bearer|password|secret|api.?key|token|\bsk-|ghp_|eyJ/i.test(value))
export const diagnosticCodes = ['RESPONSES_OUTPUT_INVALID', 'RESPONSES_FINAL_REJECTED', 'RESPONSES_STREAM_FAILED', 'RESPONSES_ID_MODEL_INVALID',
  'RESPONSES_USAGE_INVALID', 'RESPONSES_DELTA_MISMATCH', 'RESPONSES_TERMINAL_MISSING', 'RESPONSES_MULTIPLE_TERMINALS', 'RESPONSES_EVENT_INVALID',
  'RESPONSES_SEQUENCE_INVALID', 'RESPONSES_ID_INVALID', 'RESPONSES_DELTA_INVALID', 'MALFORMED_STREAM', 'STREAM_INTERRUPTED', 'STREAM_TIMEOUT',
  'STREAM_ABORTED', 'STREAM_TRANSPORT_FAILED', 'HTTP_ERROR', 'RUN_FAILED', 'PROCESS_EXIT_WITHOUT_FINISH', 'UNCLASSIFIED_FAILURE',
  'ENTRY_EXIT_NONZERO', 'ENTRY_REJECTED', 'RESULT_ARCHIVE_FAILED', 'TRIAL_SUPERVISOR_PLAN_REJECTED', 'TRIAL_INCREMENTAL_DELTA_REQUIRED',
  'INVALID_PLAN_ENVELOPE', 'EMPTY_PLAN_RESPONSE', 'PLAN_OUTPUT_TOO_LARGE', 'PLAN_VALIDATION_FAILED', 'PLANNING_RUNTIME_FAILED',
  'PLANNING_INFRASTRUCTURE_FAILED', 'RESOURCE_SCOPE_MISMATCH', 'RESOURCE_TARGET_MISMATCH', 'CANDIDATE_REJECTED',
  'TRIAL_CANDIDATE_SCHEMA', 'TRIAL_CANDIDATE_SIZE', 'TRIAL_CANDIDATE_RESPONSE_REQUIRED'] as const
export const diagnosticPhases = ['REQUEST_STARTED', 'PHYSICAL_DISPATCH_ATTEMPTED', 'HTTP_RESPONSE', 'PROTOCOL_EVENT', 'DELTA_OBSERVED',
  'RESPONSE_VALIDATED', 'REQUEST_FAILED', 'RUN_FAILED', 'PROCESS_EXIT_WITHOUT_FINISH', 'STAGE_OBSERVED', 'STAGE_REJECTED',
  'ENTRY_REJECTED', 'RESULT_ARCHIVE_FAILED', 'ENTRY_EXIT_NONZERO'] as const
const stages = ['ENTRY', 'MODEL', 'PLAN', 'CANDIDATE', 'TRUSTED_EXECUTION', 'RESULT_ARCHIVE', 'PROCESS'] as const
const controlTypes = ['API_AUTHORIZATION_VALIDATED', 'SUPERVISOR_PLANNING_OUTCOME', 'SUPERVISOR_PLAN_VALIDATED', 'CANDIDATE_REVIEW_WAITING',
  'HUMAN_CANDIDATE_APPROVED', 'CODING_AUTHORIZATION_SIGNED', 'NOT_COMPLETED', 'TASK_COMPLETED', 'OTHER'] as const
const protocolTypes = ['OTHER', 'response.created', 'response.output_text.delta', 'response.output_text.done', 'response.output_item.done',
  'response.completed', 'response.failed', 'response.incomplete', 'response.error', 'error', 'VALID_TEXT_DELTA', 'TERMINAL_RESPONSE_STRUCTURE',
  'RESPONSE_ID_MODEL_VALIDATED', 'RESPONSE_USAGE_VALIDATED', 'RESPONSE_OUTPUT_ARRAY_VALIDATED', 'RESPONSE_DELTA_PARTS_VALIDATED', 'SSE_READER_FINISHED'] as const
export const captureIdentitySchema = z.object({ taskId: identity, runId: identity })
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const shape = z.enum(['MISSING', 'NULL', 'ARRAY', 'OBJECT', 'STRING', 'NUMBER', 'BOOLEAN', 'OTHER'])
export const captureEventSchema = z.object({
  execution: faultExecutionSchema.optional(),
  eventId: identity, ...captureIdentitySchema.shape, requestId: identity.nullable(), role: z.enum(['SUPERVISOR', 'EXECUTOR']),
  providerId: z.enum(['trial-supervisor', 'trial-executor']), model: z.enum(['gpt-6.1-sol', 'deepseek-v4-pro-0813']),
  phase: z.enum(diagnosticPhases), timestamp: z.iso.datetime(), ordinal: count, code: z.enum(diagnosticCodes).nullable(),
  protocolType: z.enum(protocolTypes).nullable(), httpStatus: count.nullable(), sseContentType: z.boolean().nullable(),
  outputShape: shape.nullable(), outputCount: count.nullable(), modelMatchesExpected: z.boolean().nullable(),
  inputTokens: count.nullable(), outputTokens: count.nullable(), totalTokens: count.nullable(),
  stage: z.enum(stages).default('MODEL'), controlType: z.enum(controlTypes).nullable().default(null), causeEventId: identity.nullable().default(null),
  accountedRequests: count.nullable().default(null),
})
export type CapturedEvent = z.infer<typeof captureEventSchema>
export type ProviderDiagnosticObservation = {
  execution?: FaultExecution
  eventId: string; taskId: string; runId: string; requestId: string | null; role: 'SUPERVISOR' | 'EXECUTOR'; providerId: string; model: string
  phase: typeof diagnosticPhases[number]; code?: string; protocol?: ResponsesProtocolEvent; httpStatus?: number; sseContentType?: boolean
  stage?: typeof stages[number]; controlType?: typeof controlTypes[number]; causeEventId?: string
  accountedRequests?: number
}
export const captureManifestSchema = z.object({ schemaVersion: z.literal(2), ...captureIdentitySchema.shape,
  versionScope: trialVersionScopeSchema.optional(),
  execution: faultExecutionSchema.optional(),
  captureId: z.string().regex(/^causetrail-diagnostic-run-[a-f0-9]{32}$/),
  mode: z.enum(['OFFLINE_SSE_FIXTURE', 'LIVE_TEST_ONLY']), source: z.literal('RESPONSES_PROVIDER_OBSERVER'),
  startedAt: z.iso.datetime(), pid: count, toolsExecuted: count.nullable(), fileMutations: count.nullable() })
  .extend({ runKind: z.enum(['STREAMING_COMPATIBILITY', 'CODING_TRIAL']).default('STREAMING_COMPATIBILITY'), entryVersion: z.literal(3).nullable().default(null) })
export type CaptureManifest = z.infer<typeof captureManifestSchema>
export const failureSnapshotSchema = z.object({ manifest: captureManifestSchema, outcome: z.enum(['FAILED', 'SUCCEEDED', 'NOT_VERIFIED']),
  versionObservation: versionObservationSchema.optional(),
  endedAt: z.iso.datetime().nullable(), integrity: z.enum(['COMPLETE', 'PARTIAL']), bindingValid: z.boolean(),
  droppedEvents: count, duplicateEvents: count, persistenceFailed: z.boolean(), events: z.array(captureEventSchema).max(576) })
export type FailureSnapshot = z.infer<typeof failureSnapshotSchema>
export const captureExitSchema = z.object({ ...captureIdentitySchema.shape, pid: count, exitCode: count, timestamp: z.iso.datetime(), source: z.literal('NODE_EXIT_EVENT') })

export function projectObservation(input: ProviderDiagnosticObservation, ordinal: number): CapturedEvent {
  const structure = input.protocol?.terminalStructure
  const safeCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
  return captureEventSchema.parse({ ...input, timestamp: new Date().toISOString(), ordinal,
    stage: input.stage ?? 'MODEL', controlType: input.controlType ?? null, causeEventId: input.causeEventId ?? null,
    accountedRequests: safeCount(input.accountedRequests),
    code: input.code ? (diagnosticCodes as readonly string[]).includes(input.code) ? input.code : 'UNCLASSIFIED_FAILURE' : null,
    protocolType: input.protocol ? (protocolTypes as readonly string[]).includes(input.protocol.type) ? input.protocol.type : 'OTHER' : null,
    httpStatus: safeCount(input.httpStatus), sseContentType: typeof input.sseContentType === 'boolean' ? input.sseContentType : null,
    outputShape: structure?.outputShape ?? null, outputCount: safeCount(structure?.outputCount),
    modelMatchesExpected: typeof structure?.modelMatchesExpected === 'boolean' ? structure.modelMatchesExpected : null,
    inputTokens: safeCount(structure?.inputTokens), outputTokens: safeCount(structure?.outputTokens), totalTokens: safeCount(structure?.totalTokens) })
}
