import { z } from 'zod'
import { DurableIdentifierSchema, ExecutionAttemptIdSchema } from '../runtime/execution-attempt.js'

const safeIdentifier = DurableIdentifierSchema.refine(value => !/bearer|password|secret|api.?key|token|private.?key|\bsk-|ghp_|eyJ/i.test(value))
export const faultExecutionSchema = z.object({
  executionDomainId: safeIdentifier, domainAttemptId: ExecutionAttemptIdSchema,
  stepId: safeIdentifier, attemptId: safeIdentifier,
}).strict()
export type FaultExecution = z.infer<typeof faultExecutionSchema>
export const trialVersionScopeSchema = z.object({
  source: z.literal('APPROVED_TRIAL_HOST_REQUEST'), hostRequestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  executionPins: z.object({ programSha256: z.string().regex(/^[a-f0-9]{64}$/), preloadSha256: z.string().regex(/^[a-f0-9]{64}$/),
    nodeOptionsSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  files: z.array(z.object({ id: z.string().regex(/^(?:source(?:-(?:[2-9]|1[01]))?|test)$/), kind: z.enum(['SOURCE', 'TEST_SCRIPT']),
    relative: z.string().regex(/^[\w-]+(?:\/[\w.-]+)*\.(?:ts|tsx|js|mjs|cjs|json)$/)
      .refine(value => !/secret|credential|password|token|private|\.env/i.test(value)
        && !value.split('/').some(part => part === '.' || part === '..')),
    access: z.enum(['READ', 'WRITE']), authorizedSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).min(2).max(12).refine(files => new Set(files.map(file => file.id)).size === files.length
    && new Set(files.map(file => file.relative.toLowerCase())).size === files.length
    && files.some(file => file.id === 'source') && files.some(file => file.id === 'test')
    && files.every(file => file.id === 'test' ? file.kind === 'TEST_SCRIPT' && file.access === 'READ'
      : file.kind === 'SOURCE' && file.access === 'WRITE')),
}).strict()
export const versionObservationSchema = z.object({
  eventId: z.string().regex(/^[\w.:-]{1,180}$/), observedAt: z.iso.datetime(), source: z.literal('LOCAL_CAPTURE_FIRST_FAILURE'),
  entries: z.array(z.object({
    id: safeIdentifier, kind: z.enum(['SOURCE', 'CONFIG', 'TEST_SCRIPT', 'DEPENDENCY']),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(), status: z.enum(['VERIFIED_AT_OBSERVATION', 'NOT_VERIFIED']),
    reason: z.enum(['CAPTURED_BYTES_AT_FAILURE_OBSERVATION', 'SOURCE_UNAVAILABLE']),
  }).strict()).max(12),
}).strict()
export type VersionObservation = z.infer<typeof versionObservationSchema>
