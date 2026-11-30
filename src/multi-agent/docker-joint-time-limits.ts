/** Fixed Docker joint scope ceilings. These are review inputs, never permission
 * to extend a signed parent grant or to replay a consumed admission. */
export const DOCKER_JOINT_CODING_BUDGET = Object.freeze({ maxOperations: 2, maxMutations: 1, maxTestRuns: 1,
  maxExecutions: 1, maxRepairs: 0 as const, maxFileBytes: 65536, maxDurationMs: 1200000, maxProviderRequests: 0 as const })
export const DOCKER_JOINT_VALIDATOR_MAX_MS = 600000
export const DOCKER_JOINT_COMPLETION_MARGIN_MS = 30000
