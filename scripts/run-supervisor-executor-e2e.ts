import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  createModelCapability,
  createProviderConfiguration,
  createProviderModelIdentity,
  type ProviderConfiguration,
} from '../src/runtime/index.js'
import {
  loadRealAgentConfig,
  realAgentEnvironmentStatus,
  resolveRealAgentConfig,
} from '../src/real-agent/index.js'
import { runSupervisorExecutorProbe } from '../src/evaluation/supervisor-executor.js'

type Args = {
  config: string
  output: string
}

function parseArgs(argv: string[]): Args {
  const timestamp = new Date().toISOString().replace(/[^0-9TZ]/g, '')
  const args: Args = {
    config: path.resolve('config', 'real-agent.example.json'),
    output: path.resolve('..', 'outputs', 'phase-9.4.5-real-supervisor-executor', `run-${timestamp}`),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => argv[++index]
    if (arg === '--config') args.config = path.resolve(next())
    else if (arg === '--output') args.output = path.resolve(next())
  }
  return args
}

async function writeStatus(output: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(output, { recursive: true })
  await writeFile(
    path.join(output, 'run-status.json'),
    JSON.stringify(value, null, 2) + '\n',
    { encoding: 'utf8', flag: 'wx' },
  )
}

function defaultChatPath(baseUrl: string): string {
  const pathname = new URL(baseUrl).pathname.replace(/\/+$/, '')
  return pathname.endsWith('/v1') || pathname.endsWith('/api/v3')
    ? '/chat/completions'
    : '/v1/chat/completions'
}

function providerConfiguration(
  providerId: string,
  modelId: string,
  baseUrl: string,
  authReference: string,
  requestTimeoutMs: number,
  maxOutputTokens: number,
  chatCompletionsPath: string,
): ProviderConfiguration {
  const model = createProviderModelIdentity({
    provider_id: providerId,
    model_id: modelId,
    model_version: 'configured',
  })
  return createProviderConfiguration({
    provider_id: providerId,
    type: 'openai-compatible',
    base_url: baseUrl,
    auth_reference: authReference,
    models: [{
      identity: model,
      capabilities: createModelCapability({
        chat: true,
        stream: false,
        streaming: false,
        tool_calling: true,
        vision: false,
        context_window: null,
      }),
    }],
    options: {
      request_timeout_ms: Math.min(requestTimeoutMs, 30000),
      max_output_tokens: Math.min(maxOutputTokens, 512),
      max_retries: 0,
      stream: false,
      chat_completions_path: chatCompletionsPath,
    },
  })
}

const args = parseArgs(process.argv.slice(2))
const config = await loadRealAgentConfig(args.config)
const environment = realAgentEnvironmentStatus(config)
const missing = Object.entries(environment)
  .filter(([, state]) => state === 'missing')
  .map(([name]) => name)

if (missing.length > 0) {
  await writeStatus(args.output, {
    status: 'SKIPPED',
    reason: 'required real-provider environment variables are missing',
    environment: Object.fromEntries(Object.entries(environment).map(([name, state]) => [name, state === 'present' ? 'present' : 'missing'])),
    created_at: new Date().toISOString(),
  })
  console.log(JSON.stringify({ status: 'SKIPPED', output: args.output }, null, 2))
} else {
  const resolved = resolveRealAgentConfig(config, args.config)
  if (resolved.protocol !== 'openai-chat-completions') {
    await writeStatus(args.output, {
      status: 'SKIPPED',
      reason: 'the bounded Supervisor/Executor probe requires openai-chat-completions',
      protocol: resolved.protocol,
      created_at: new Date().toISOString(),
    })
    console.log(JSON.stringify({ status: 'SKIPPED', output: args.output }, null, 2))
  } else {
    try {
      const providerId = 'configured-real-supervisor-e2e'
      const chatCompletionsPath = process.env.MINICODE_REAL_CHAT_COMPLETIONS_PATH?.trim()
        || defaultChatPath(resolved.baseUrl)
      const configuration = providerConfiguration(
        providerId,
        resolved.model,
        resolved.baseUrl,
        `env:${config.apiKeyEnv}`,
        resolved.requestTimeoutMs,
        resolved.maxOutputTokens,
        chatCompletionsPath,
      )
      const report = await runSupervisorExecutorProbe({
        mode: 'live',
        configuration,
        route: {
          provider_id: providerId,
          model_id: resolved.model,
          model_version: 'configured',
        },
        outputDirectory: args.output,
        maxProviderAttempts: 2,
        providerOptions: {
          credentialResolver: () => resolved.apiKey,
          sourcePath: args.config,
        },
      })
      console.log(JSON.stringify({
        status: report.status,
        mode: report.mode,
        output: args.output,
        http_requests: report.http_requests,
        http_statuses: report.http_statuses,
        tool_executions: report.tool_executions,
        result_consumed: report.result_consumed,
        validation_status: report.validation_status,
        checkpoint_status: report.checkpoint_status,
        snapshot_created: report.snapshot_id !== undefined,
        failure_class: report.failure_class,
      }, null, 2))
      if (report.status !== 'PASS') process.exitCode = 1
    } catch (error) {
      await writeStatus(args.output, {
        status: 'ERROR',
        error_type: error instanceof Error ? error.name : 'UnknownError',
        created_at: new Date().toISOString(),
      })
      console.error(JSON.stringify({ status: 'ERROR', output: args.output }, null, 2))
      process.exitCode = 1
    }
  }
}
