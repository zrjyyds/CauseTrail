import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createCommandExecutor, selectCommandExecutorName } from '../src/execution/index.js'
import { runCommandTool } from '../src/tools/run-command.js'
import { withRuntimeExecutionDispatchGuard } from '../src/runtime/context/runtime-invocation-lifecycle.js'
import type { ToolContext } from '../src/tool.js'
import type { CommandExecutionRequest } from '../src/execution/types.js'

for (const name of ['deepseek-windows-acl', '@deepseek-ai/dsh-sandbox-windows-acl']) {
  it(`blocks ${name} without falling back to host`, () => {
    assert.throws(() => selectCommandExecutorName(name), /COMMAND_EXECUTOR_BLOCKED_S1/)
    assert.throws(() => createCommandExecutor({ name }), /COMMAND_EXECUTOR_BLOCKED_S1/)
  })
}

it('strict workspace-write readiness never treats legacy host or docker as verified isolation', () => {
  for (const name of ['host', 'docker']) {
    assert.throws(() => createCommandExecutor({ name, requireStrictWorkspaceWrite: true }), /STRICT_S1_UNAVAILABLE/)
  }
})

function context(execute: (request: CommandExecutionRequest) => never): ToolContext {
  return { cwd: process.cwd(), command_options: { backend: 'host', timeoutMs: 1000,
    maxOutputBytes: 1024, environment: {}, executor: { backend: 'host', execute } } }
}

it('strict runs reject even a supplied executor before foreground or background dispatch', async () => {
  const toolContext = context(() => { throw new Error('MUST_NOT_DISPATCH') })
  toolContext.command_options = { ...toolContext.command_options!, requireStrictWorkspaceWrite: true }
  for (const command of ['echo boundary-test', 'echo boundary-test &']) {
    await assert.rejects(runCommandTool.run({ command }, toolContext), /STRICT_S1_UNAVAILABLE/)
  }
})

it('denies detached shell before launching through a custom executor or copying host environment', async () => {
  let dispatched = 0, guarded = 0
  const toolContext = context(() => { dispatched++; throw new Error('MUST_NOT_DISPATCH') })
  const result = await withRuntimeExecutionDispatchGuard(() => { guarded++ }, () =>
    runCommandTool.run({ command: 'echo boundary-test &' }, toolContext))
  assert.equal(result.ok, false)
  assert.equal(result.output, 'BACKGROUND_COMMAND_REQUIRES_SUPERVISED_EXECUTOR')
  assert.equal(result.backgroundTask, undefined)
  assert.equal(dispatched, 0)
  assert.equal(guarded, 1)
})

it('checks the runtime lifecycle for background snippets', async () => {
  await assert.rejects(withRuntimeExecutionDispatchGuard(() => { throw new Error('LEASE_EXPIRED') }, () =>
    runCommandTool.run({ command: 'echo boundary-test &' }, context(() => { throw new Error('MUST_NOT_DISPATCH') }))), /LEASE_EXPIRED/)
})

it('blocks environment-selected ACL backend for foreground and background shell snippets', async () => {
  const previous = process.env.MINI_CODE_COMMAND_EXECUTOR
  try {
    process.env.MINI_CODE_COMMAND_EXECUTOR = 'deepseek-windows-acl'
    for (const command of ['echo boundary-test', 'echo boundary-test &']) {
      await assert.rejects(runCommandTool.run({ command }, { cwd: process.cwd() }), /COMMAND_EXECUTOR_BLOCKED_S1/)
    }
  } finally {
    if (previous === undefined) delete process.env.MINI_CODE_COMMAND_EXECUTOR
    else process.env.MINI_CODE_COMMAND_EXECUTOR = previous
  }
})

it('routes executable requests through the supplied executor with the trusted environment and dispatch guard', async () => {
  const captured: CommandExecutionRequest[] = []
  const toolContext = context(request => { captured.push(request); throw new Error('INTERCEPTED_WITHOUT_SPAWN') })
  const guard = () => undefined
  toolContext.command_options = { ...toolContext.command_options!, beforeDispatch: guard, environment: { SAFE: '1' } }
  for (const command of ['powershell.exe', 'python', 'git', 'bash']) {
    await assert.rejects(runCommandTool.run({ command, args: ['probe'] }, toolContext), /INTERCEPTED_WITHOUT_SPAWN/)
  }
  assert.equal(captured.length, 4)
  for (const request of captured) {
    assert.deepEqual(request.environment, { SAFE: '1' })
    assert.equal(request.beforeDispatch, guard)
    assert.equal(request.workingDirectory, process.cwd())
  }
})
