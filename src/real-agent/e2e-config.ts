import { z } from 'zod'
import { lstat, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REAL_PROVIDER_E2E_VERSION = 'REAL_PROVIDER_E2E_V1' as const
export const REAL_E2E_SCENARIOS = ['RP01', 'RP02', 'RP03', 'RP04', 'RP05', 'RP06', 'RP07'] as const
export type RealE2EScenario = typeof REAL_E2E_SCENARIOS[number]
export const RealE2EClassificationSchema = z.enum([
  'PASS', 'LIVE_ENVIRONMENT_UNAVAILABLE', 'PRECONDITION_FAILED',
  'PROVIDER_AUTH_FAILURE', 'PROVIDER_RATE_LIMITED', 'PROVIDER_SERVER_ERROR',
  'PROVIDER_TIMEOUT', 'PROVIDER_NETWORK_FAILURE', 'STREAM_INTERRUPTED',
  'MALFORMED_PROVIDER_RESPONSE', 'INVALID_TOOL_CALL', 'TOOL_POLICY_REJECTED',
  'TOOL_EXECUTION_FAILED', 'AGENT_LOOP_LIMIT_REACHED', 'RUNTIME_FAILURE',
])
export const RealE2EResultSchema = z.object({
  schema_version: z.literal(REAL_PROVIDER_E2E_VERSION),
  execution_id: z.string(), scenario_id: z.string(), provider: z.string(), model: z.string(),
  mode: z.enum(['LIVE', 'INJECTED']), network_allowed: z.boolean(),
  logical_request_count: z.number().int().nonnegative(),
  physical_attempt_count: z.number().int().nonnegative(),
  model_turn_count: z.number().int().nonnegative(), tool_call_count: z.number().int().nonnegative(),
  request_ids: z.array(z.string()),
  usage: z.object({ input_tokens: z.number().nonnegative().nullable(), output_tokens: z.number().nonnegative().nullable(),
    total_tokens: z.number().nonnegative().nullable(), source: z.enum(['ACTUAL', 'NOT_REPORTED', 'PARTIAL']),
    scope: z.literal('REPORTED_RESPONSES_ONLY'), cost: z.literal('NOT_MEASURED') }),
  budget_outcome: z.string(), trace_refs: z.array(z.string()), workspace: z.string(),
  classification: RealE2EClassificationSchema, error_class: z.string().nullable(),
  duration_ms: z.number().finite().nonnegative(), secret_scan_status: z.enum(['PASS', 'FAIL']),
  checks: z.record(z.string(), z.boolean()),
  observation_of: z.array(z.string()).optional(),
  evidence_ref: z.string().optional(),
  acceptance_ref: z.string().optional(),
  shared_evidence: z.object({ source_execution: z.string(), source_scenario: z.string(),
    source_evidence_id: z.string(), reused_evidence_type: z.enum(['TOOL_CALL', 'MULTI_TURN', 'ACCOUNTING']),
    coverage_justification: z.string().max(256) }).strict().optional(),
}).strict()
export type RealE2EResult = z.infer<typeof RealE2EResultSchema>

export type RealE2EConfig = Readonly<{
  mode: 'LIVE' | 'INJECTED'
  provider: 'volcengine-ark' | 'deepseek'
  model: string
  baseUrl: string
  credential: string
  allowNetwork: boolean
  liveOptIn: boolean
  maxPhysicalRequests: number
  maxModelTurns: number
  maxToolCalls: number
  maxTokens: number
  maxRetries: number
  timeoutMs: number
  preserveWorkspace: boolean
}>

export function validateRealE2EConfig(config: RealE2EConfig): void {
  if (!['LIVE', 'INJECTED'].includes(config.mode)) throw new Error('Invalid E2E mode')
  for (const [value, max] of [[config.maxPhysicalRequests, 10], [config.maxModelTurns, 4],
    [config.maxToolCalls, 3], [config.maxTokens, 512], [config.timeoutMs, 30000]]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid E2E bound')
  }
  if (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0 || config.maxRetries > 2) {
    throw new Error('Invalid E2E retry bound')
  }
  const allowedProvider = ['volcengine-ark', 'deepseek'].includes(config.provider)
  if (!allowedProvider || !config.model || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(config.model)) {
    throw new Error('LIVE_E2E_DISABLED: explicit supported provider and model required')
  }
  if (config.mode === 'LIVE') {
    if (!config.liveOptIn || !config.allowNetwork || !config.credential.trim()) {
      throw new Error('LIVE_E2E_DISABLED: opt-in, network flag, and credential required')
    }
    const url = new URL(config.baseUrl)
    const expected = config.provider === 'volcengine-ark'
      ? 'https://ark.cn-beijing.volces.com/api/v3' : 'https://api.deepseek.com'
    if (url.username || url.password || url.search || url.hash || config.baseUrl.replace(/\/$/, '') !== expected) {
      throw new Error('LIVE_E2E_DISABLED: endpoint is not allowlisted')
    }
  } else if (config.allowNetwork) throw new Error('Injected E2E cannot allow network')
}

export function resolveRealE2EConfig(args: readonly string[], env: NodeJS.ProcessEnv = process.env): RealE2EConfig {
  const options = parseRealE2EOptions(args)
  const value = (name: string) => options.values.get(name)
  const offline = args.includes('--offline')
  const provider = value('--provider') as RealE2EConfig['provider']
  const model = value('--model') ?? (offline ? 'injected-model' : env.MINICODE_SECOND_PROVIDER_MODEL ?? '')
  const config: RealE2EConfig = {
    mode: offline ? 'INJECTED' : 'LIVE',
    provider: provider ?? (offline ? 'volcengine-ark' : '' as RealE2EConfig['provider']),
    model,
    baseUrl: offline ? 'https://provider.invalid' : (env.MINICODE_SECOND_PROVIDER_BASE_URL ?? ''),
    credential: offline ? 'MINICODE_TEST_SECRET_SENTINEL' : (env.MINICODE_SECOND_PROVIDER_API_KEY ?? ''),
    allowNetwork: args.includes('--allow-network'), liveOptIn: env.MINICODE_REAL_E2E === '1',
    maxPhysicalRequests: Number(value('--max-requests') ?? 10), maxModelTurns: 4, maxToolCalls: 3, maxTokens: 256,
    maxRetries: 0, timeoutMs: 10000, preserveWorkspace: args.includes('--preserve-workspace'),
  }
  validateRealE2EConfig(config)
  return Object.freeze(config)
}

export function parseRealE2EOptions(args: readonly string[]) {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  const valueNames = ['--provider', '--model', '--output-root', '--plan', '--max-requests']
  const flagNames = ['--offline', '--allow-network', '--preserve-workspace', '--dry-run']
  for (let i = 0; i < args.length; i++) {
    const name = args[i]
    if (values.has(name) || flags.has(name)) throw new Error('INVALID_CLI_OPTION: duplicate option')
    if (flagNames.includes(name)) flags.add(name)
    else if (valueNames.includes(name)) {
      const value = args[++i]
      if (!value || value.startsWith('--')) throw new Error('INVALID_CLI_OPTION: missing value')
      values.set(name, value)
    } else throw new Error('UNSUPPORTED_CLI_OPTION')
  }
  const plan = values.get('--plan') ?? 'full'
  if (plan !== 'full' && plan !== 'targeted') throw new Error('INVALID_CLI_OPTION: unsupported plan')
  return { values, flags, plan, dryRun: flags.has('--dry-run') } as const
}

export const REAL_E2E_OUTPUT_AREA = fileURLToPath(new URL('../../../outputs/phase-9.7-real-provider-e2e/', import.meta.url))

/** Validate every existing ancestor, including Windows junctions. Does not create anything. */
export async function validateE2EOutputRoot(root: string, controlled = true): Promise<string> {
  const fail = () => { throw new Error('E2E_OUTPUT_ROOT_INVALID') }
  if (!path.isAbsolute(root) || root.startsWith('\\\\') || root.split(/[\\/]/).includes('..')) fail()
  const absolute = path.resolve(root)
  const source = fileURLToPath(new URL('../../', import.meta.url))
  const below = (parent: string) => {
    const relative = path.relative(parent, absolute)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  }
  if (below(source) || /phase-9\.6/i.test(absolute)) fail()
  if (controlled) {
    const relative = path.relative(REAL_E2E_OUTPUT_AREA, absolute)
    if (!below(REAL_E2E_OUTPUT_AREA) || !/^(runs|live-executions|targeted-repair-validation)([\\/]|$)/.test(relative)) fail()
  }
  let current = path.parse(absolute).root
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    // Reject NTFS alternate streams and execution directories even when their files are missing.
    if (part.includes(':') || /^(rp-|live-ark-|e2e-)/.test(part)) fail()
    current = path.join(current, part)
    try {
      const info = await lstat(current)
      if (!info.isDirectory() || info.isSymbolicLink()) fail()
      if (path.relative(current, await realpath(current)) !== '') fail()
      if (controlled || current === absolute) {
        const names = await readdir(current)
        const container = ['runs', 'live-executions', 'targeted-repair-validation'].includes(path.relative(REAL_E2E_OUTPUT_AREA, current))
        if (!container && names.some(n => /^(execution\.json|result\.json|suite(?:-[^.]+)?\.json|trace\.jsonl)$/.test(n))) fail()
      }
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }
  return absolute
}
