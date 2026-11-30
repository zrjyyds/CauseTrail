import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createCommandExecutor } from '../src/execution/index.js'
import type { CommandExecutionRequest, CommandExecutor } from '../src/execution/types.js'
import type { ToolContext } from '../src/tool.js'
import { runCommandTool } from '../src/tools/run-command.js'

const linuxProfile = { protocol: 'causetrail-linux-docker-candidate-v1' as const, imageId: 'sha256:' + 'a'.repeat(64) }

function context(executor: CommandExecutor): ToolContext {
  return { cwd: process.cwd(), command_options: { backend: 'docker', linuxProfile,
    taskId: 'route-task', runId: 'route-run', timeoutMs: 1000, maxOutputBytes: 1024,
    environment: { SAFE: 'fixed' }, beforeDispatch: () => undefined, executor } }
}

it('trusted Docker tool route preserves argv, identity, cancellation and dispatch guard', async () => {
  const captured: CommandExecutionRequest[] = [], abort = new AbortController()
  const toolContext = context({ backend: 'docker', supportsDispatchGuard: true,
    async execute(request) { captured.push(request); throw new Error('INTERCEPTED_OFFLINE') } })
  toolContext.command_options = { ...toolContext.command_options!, signal: abort.signal }
  for (const command of ['node', 'python', 'git']) {
    await assert.rejects(runCommandTool.run({ command, args: ['literal;argument', 'with space'] }, toolContext), /INTERCEPTED_OFFLINE/)
  }
  assert.equal(captured.length, 3)
  for (const request of captured) {
    assert.deepEqual(request.args, ['literal;argument', 'with space'])
    assert.deepEqual(request.environment, { SAFE: 'fixed' })
    assert.equal(request.taskId, 'route-task'); assert.equal(request.runId, 'route-run')
    assert.equal(request.signal, abort.signal)
    assert.equal(request.beforeDispatch, toolContext.command_options?.beforeDispatch)
  }
})

it('strict workspace gate rejects candidate backend before any supplied execution', async () => {
  let calls = 0
  const toolContext = context({ backend: 'docker', supportsDispatchGuard: true,
    async execute() { calls++; throw new Error('MUST_NOT_EXECUTE') } })
  toolContext.command_options = { ...toolContext.command_options!, requireStrictWorkspaceWrite: true }
  await assert.rejects(runCommandTool.run({ command: 'node', args: ['safe.mjs'] }, toolContext), /STRICT_S1_UNAVAILABLE/)
  assert.equal(calls, 0)
})

it('Linux profile cannot silently select an unrestricted host', async () => {
  assert.throws(() => createCommandExecutor({ name: 'host', linuxProfile }))
  let calls = 0
  await assert.rejects(runCommandTool.run({ command: 'node', args: ['safe.mjs'] }, context({ backend: 'host',
    async execute() { calls++; throw new Error('MUST_NOT_EXECUTE') } })), /BACKEND_MISMATCH/)
  assert.equal(calls, 0)
})

it('legacy Docker guard mismatch and background tools remain blocked', async () => {
  let calls = 0
  const executor: CommandExecutor = { backend: 'docker',
    async execute() { calls++; throw new Error('MUST_NOT_EXECUTE') } }
  await assert.rejects(runCommandTool.run({ command: 'node', args: ['safe.mjs'] }, context(executor)), /DISPATCH_GUARD/)
  const result = await runCommandTool.run({ command: 'echo probe &' }, context({ ...executor, supportsDispatchGuard: true }))
  assert.equal(result.ok, false)
  assert.equal(result.output, 'BACKGROUND_COMMAND_REQUIRES_SUPERVISED_EXECUTOR')
  assert.equal(calls, 0)
})
