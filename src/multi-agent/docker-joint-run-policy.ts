import { z } from 'zod'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
/** Signed TaskGrant extension, never an authority object on its own. */
export const runAutomationSchema = z.object({
  schema: z.literal('causetrail.fixed-run.automation.v1'),
  taskId: z.literal('CAUSETRAIL_DOCKER_JOINT_d5e0c188c9634e7e8b42f5a3c7757fca'),
  runId: z.literal('d5e0c188c9634e7e8b42f5a3c7757fca'),
  baseHead: z.string().regex(/^[a-f0-9]{40}$/), initialSha256: digest, runnerSha256: digest,
  testManifestDigest: digest, imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  candidatePath: z.literal('src/ttl-cache.ts'), candidateReview: z.literal('FIXED_TTL_SCOPE_ONLY'),
  checkpoint: z.literal('TRUSTED_DOCKER_VALIDATOR_REQUIRED'), maximumCandidates: z.literal(1),
  maximumUses: z.literal(1), automaticRetries: z.literal(0),
}).strict()
export type RunAutomationPolicy = Readonly<z.infer<typeof runAutomationSchema>>
export const currentUserAutomationSchema = runAutomationSchema.extend({
  schema: z.literal('causetrail.current-user.automation.v1'),
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), runId: z.string().regex(/^[a-f0-9]{32}$/),
}).strict()
export const currentUserProjectAutomationSchema = currentUserAutomationSchema.extend({
  schema: z.literal('causetrail.current-user.project-automation.v1'),
  candidatePath: z.string().min(1).max(240),
  candidateReview: z.literal('FIXED_TYPESCRIPT_PROJECT_SCOPE_ONLY'),
  projectManifest: z.array(z.string().min(1).max(240)).min(1).max(9),
  behaviorChecks: z.number().int().min(1).max(16),
}).strict()
export const currentUserRunAutomationSchema = z.discriminatedUnion('schema', [currentUserAutomationSchema, currentUserProjectAutomationSchema])
export type CodingAutomationPolicy = RunAutomationPolicy | Readonly<z.infer<typeof currentUserRunAutomationSchema>>
