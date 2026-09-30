import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { runSupervisorExecutorProbe } from '../src/evaluation/supervisor-executor.js'
import {
  createModelCapability,
  createProviderConfiguration,
  createProviderModelIdentity,
} from '../src/runtime/index.js'
import type { ProviderConfiguration } from '../src/runtime/index.js'

function configuration(): ProviderConfiguration {
  const providerId = 'offline-supervisor-e2e'
  const model = createProviderModelIdentity({
    provider_id: providerId,
    model_id: 'deterministic-tool-model',
    model_version: '1',
  })
  return createProviderConfiguration({
    provider_id: providerId,
    type: 'openai-compatible',
    base_url: 'https://offline-supervisor-e2e.invalid',
    auth_reference: 'env:MINICODE_OFFLINE_E2E_KEY',
    models: [{
      identity: model,
      capabilities: createModelCapability({
        chat: true,
        stream: false,
        streaming: false,
        tool_calling: true,
        vision: false,
        context_window: 16384,
      }),
    }],
    options: {
      max_retries: 0,
      stream: false,
      max_output_tokens: 512,
    },
  })
}

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Phase 9.4.5 bounded Supervisor -> Executor E2E', () => {
  for (const correctAnswer of [true, false]) {
    it(correctAnswer
      ? 'runs the managed OpenAI-compatible tool loop through validation and Snapshot'
      : 'rejects an incorrect Executor answer without approving or creating a Snapshot', async () => {
    const outputDirectory = await mkdtemp(path.join(os.tmpdir(), 'minicode-supervisor-e2e-output-'))
    let calls = 0
    const seenToolCallIds: string[] = []
    try {
      const report = await runSupervisorExecutorProbe({
        mode: 'offline',
        configuration: configuration(),
        route: {
          provider_id: 'offline-supervisor-e2e',
          model_id: 'deterministic-tool-model',
          model_version: '1',
        },
        outputDirectory,
        providerOptions: {
          credentialResolver: () => 'offline-e2e-credential',
          fetchImpl: (async (_input, init) => {
            calls += 1
            const body = JSON.parse(String(init?.body)) as {
              messages?: Array<Record<string, unknown>>
            }
            const messages = body.messages ?? []
            const toolMessage = messages.find(message => message.role === 'tool')
            if (toolMessage === undefined) {
              return response({
                id: 'offline-e2e-tool-call',
                choices: [{
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{
                      id: 'offline-call-1',
                      type: 'function',
                      function: {
                        name: 'read_file',
                        arguments: JSON.stringify({ path: 'assigned.txt' }),
                      },
                    }],
                  },
                  finish_reason: 'tool_calls',
                }],
                usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
              })
            }
            const assistantToolCall = messages.find(message => message.tool_calls !== undefined)
            const toolCalls = assistantToolCall?.tool_calls as Array<{ id?: string }> | undefined
            if (toolCalls?.[0]?.id !== undefined) seenToolCallIds.push(toolCalls[0].id)
            assert.equal(toolMessage.tool_call_id, 'offline-call-1')
            const toolContent = String(toolMessage.content)
            const match = toolContent.match(/TRUNCATED: no\n([\s\S]*)$/)
            assert.ok(match?.[1])
            return response({
              id: 'offline-e2e-final',
              choices: [{
                index: 0,
                message: { role: 'assistant', content: `<final>${correctAnswer ? match[1] : 'incorrect'}</final>` },
                finish_reason: 'stop',
              }],
              usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
            })
          }) as typeof fetch,
        },
      })

      assert.equal(report.status, correctAnswer ? 'PASS' : 'FAIL')
      assert.equal(report.mode, 'offline')
      assert.equal(calls, 2)
      assert.deepEqual(seenToolCallIds, ['offline-call-1'])
      assert.equal(report.http_requests, 2)
      assert.deepEqual(report.http_statuses, [200, 200])
      assert.equal(report.tool_executions, 1)
      assert.equal(report.result_consumed, true)
      assert.equal(report.identity_correlated, true)
      assert.equal(report.validation_status, correctAnswer ? 'PASS' : 'FAIL')
      assert.equal(report.checkpoint_status, correctAnswer ? 'APPROVED' : 'REJECTED')
      assert.equal(report.failure_class, correctAnswer ? undefined : 'VALIDATION_FAILURE')
      assert.equal(report.snapshot_id?.startsWith('snapshot-'), correctAnswer ? true : undefined)
      assert.equal(report.domain.status, correctAnswer ? 'COMPLETED' : 'BLOCKED')
      assert.equal(report.trace_health.incomplete, false)

      const trace = await readFile(path.join(outputDirectory, 'trace.jsonl'), 'utf8')
      assert.equal(trace.includes('offline-e2e-credential'), false)
      assert.equal(trace.includes('MINICODE_'), false)
      const persisted = JSON.parse(await readFile(path.join(outputDirectory, 'report.json'), 'utf8')) as typeof report
      assert.equal(persisted.status, report.status)
      if (!correctAnswer) {
        await assert.rejects(readFile(path.join(outputDirectory, 'snapshot.json')), { code: 'ENOENT' })
        const recovery = JSON.parse(await readFile(path.join(outputDirectory, 'recovery.json'), 'utf8')) as {
          action?: string
        }
        assert.equal(recovery.action, 'ABORT_BRANCH')
      }
    } finally {
      await rm(outputDirectory, { recursive: true, force: true })
    }
    })
  }

  it('stops before a second Provider request when the attempt budget is exhausted', async () => {
    const outputDirectory = await mkdtemp(path.join(os.tmpdir(), 'minicode-supervisor-e2e-budget-'))
    let calls = 0
    try {
      const report = await runSupervisorExecutorProbe({
        mode: 'offline',
        configuration: configuration(),
        route: {
          provider_id: 'offline-supervisor-e2e',
          model_id: 'deterministic-tool-model',
          model_version: '1',
        },
        outputDirectory,
        maxProviderAttempts: 1,
        providerOptions: {
          credentialResolver: () => 'offline-e2e-credential',
          fetchImpl: (async () => {
            calls += 1
            return response({
              id: 'offline-e2e-budget-tool-call',
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{
                    id: 'offline-budget-call-1',
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments: JSON.stringify({ path: 'assigned.txt' }),
                    },
                  }],
                },
                finish_reason: 'tool_calls',
              }],
              usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
            })
          }) as typeof fetch,
        },
      })

      assert.equal(report.status, 'FAIL')
      assert.equal(report.failure_class, 'BUDGET_EXHAUSTED')
      assert.equal(calls, 1)
      assert.equal(report.http_requests, 1)
      assert.equal(report.result_consumed, false)
      assert.equal(report.snapshot_id, undefined)
      assert.equal(report.trace_health.incomplete, false)

      const failure = JSON.parse(await readFile(path.join(outputDirectory, 'failure.json'), 'utf8')) as {
        failure_class?: string
      }
      const recovery = JSON.parse(await readFile(path.join(outputDirectory, 'recovery.json'), 'utf8')) as {
        action?: string
      }
      assert.equal(failure.failure_class, 'BUDGET_EXHAUSTED')
      assert.equal(recovery.action, 'ABORT_BRANCH')
    } finally {
      await rm(outputDirectory, { recursive: true, force: true })
    }
  })
})
