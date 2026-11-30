import assert from 'node:assert/strict'
import { createPublicKey } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import { createTrialProviders, generateTrialCandidate, TRIAL_MODELS } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { createApprovedCandidateAuthority } from '../src/multi-agent/approved-candidate-application.js'
import { ExecutorSingleStepBridge, getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { createTrustedCandidateExecution } from '../src/multi-agent/trusted-candidate-execution.js'
import { safePipeError } from '../src/multi-agent/windows-pipe-telemetry.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { setupCodingFixture, codingFinalPending } from './coding-e2e-fixture.js'
import { assertCodingReparseBoundary } from '../src/multi-agent/pinned-coding-files.js'

const source = readFileSync(new URL('../scripts/t2-trusted-execution-host.ts', import.meta.url), 'utf8')
const supervisor = readFileSync(new URL('../scripts/t2-trusted-execution-supervisor.ps1', import.meta.url), 'utf8')
const supervisorEnvironment = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: process.env.TEMP, TMP: process.env.TMP }

function checkSupervisorDispatch(frame: Record<string, any>, mutate = '') {
  const start = supervisor.indexOf('$workspace = [IO.Path]::GetFullPath($active.workingDirectory)')
  const end = supervisor.indexOf('$snapshots =', start)
  assert.ok(start > 0 && end > start)
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const script = `Set-StrictMode -Version Latest;$ErrorActionPreference='Stop';` +
    `$message=${quote(JSON.stringify(frame))}|ConvertFrom-Json;$active=$message.dispatch;` +
    `$runId=$active.binding.runId;$attemptId=$active.binding.attemptId;$info=@{FileName=${quote(process.execPath)}};` +
    mutate + supervisor.slice(start, end) + ";'DISPATCH_CONTRACT_ACCEPTED'"
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  return spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', timeout: 10000, windowsHide: true, env: supervisorEnvironment,
  })
}

async function dispatchPreflight(mode: 'launch-failure' | 'bad-candidate' | 'bad-observation' | 'configuration-failure' | 'bad-scope' | 'async-dispose-rejection') {
  const tree = ts.createSourceFile('host.ts', source, ts.ScriptTarget.Latest, true)
  const importEnd = tree.statements.filter(ts.isImportDeclaration).at(-1)!.end
  const body = source.slice(importEnd).replace('fileURLToPath(import.meta.url)', '"HOST_SNAPSHOT"')
  assert.equal(source.split('fileURLToPath(import.meta.url)').length, 2)
  const compiled = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const root = 'C:\\Program Files\\MiniCodeT2CandidateTest-V2\\versions\\rerun-v2-3c826f7984244ba4adc084075be75005'
  const runId = '3c826f7984244ba4adc084075be75005'
  const pinned = 'OFFLINE_HOST_SNAPSHOT'
  const manifest = { taskId: 'MINICODE_MAINLINE_T2_TRUSTED_EXECUTION_V1', runId, versionRoot: root,
    attempts: { A: 't2-rerun-v2-' + runId + '-A', B: 't2-rerun-v2-' + runId + '-B' },
    files: [{ path: 'src/multi-agent/t2-host.mjs', length: pinned.length, sha256: codingSha256(pinned) }],
    candidateSha256: codingSha256('export function add(a, b) { return a + b }\n'),
    command: { program: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 15000, maxOutputBytes: 8192 },
    budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0,
      maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 } }
  const lines = new EventEmitter()
  const frames: Record<string, any>[] = []
  const errors: string[] = []
  const directories: string[] = []
  const providerInstances: ReturnType<typeof createTrialProviders>[] = []
  const contractChecks: ReturnType<typeof checkSupervisorDispatch>[] = []
  const calls = { close: 0, dispose: 0, cleanup: 0, start: 0, launch: 0 }
  let disposalSettled = false
  let brokerClosedAfterDisposal = false
  const fakeProcess = { execPath: process.execPath, pid: process.pid, exitCode: 0, stdin: { pause() {} },
    stderr: { write() {} }, stdout: { write(line: string) {
      const frame = JSON.parse(line.slice('T2CONTROL\t'.length))
      frames.push(frame)
      if (frame.kind === 'HOST_BOOTSTRAP') queueMicrotask(() => lines.emit('line', JSON.stringify({ executionId: 'bootstrap', kind: 'INIT',
        value: { controllerSid: 'S-1-5-21-4275230604-61085315-700931950-1035' } })))
      if (frame.kind === 'LAUNCH') {
        if (mode === 'launch-failure') {
          for (const mutation of ['', '$active.args[0]="unapproved";', '$message.scope.command.timeoutMs=1;', '$message.authorizationId="";', '$active.binding.attemptId="wrong";']) {
            contractChecks.push(checkSupervisorDispatch(frame, mutation))
          }
        }
        if (mode === 'launch-failure') queueMicrotask(() => lines.emit('line', JSON.stringify({ kind: 'ERROR', stage: 'OFFLINE_LAUNCH_DISABLED', code: 'NO_OS_PROCESS' })))
        else queueMicrotask(() => lines.emit('line', JSON.stringify({ executionId: frame.dispatch.executionId, kind: 'OBSERVED',
          value: { proof: 'OFFLINE_MOCK', sid: 'S-1-5-21-1-2-3-9999', pid: 4242, elevated: false } })))
      }
      if (frame.kind === 'CLEANUP') queueMicrotask(() => lines.emit('line', JSON.stringify({ executionId: frame.executionId, kind: 'CLEANUP',
        value: { pid: 4242, terminated: true, forced: false, handlesClosed: true, descendantsRemaining: 0 } })))
    } } }
  const previousGuard = process.env.MINICODE_P0_B_TEST_GUARD
  process.env.MINICODE_P0_B_TEST_GUARD = pathToFileURL(path.resolve('test/offline-network-guard.mjs')).href
  try {
    await runInNewContext('(async () => {' + compiled + '\n})()', {
      assert, Error, realpathSync, assertCodingReparseBoundary, path: { ...path, join: (...parts: string[]) => parts[0] === root && parts.slice(1).join('/') === 'code/node.exe'
        ? process.execPath : path.join(...parts) }, os, process: fakeProcess, Response, URL, queueMicrotask,
      createInterface: () => Object.assign(lines, { close() {} }),
      readFileSync: (file: string) => file.endsWith('assets.json') ? JSON.stringify(manifest)
        : file === 'HOST_SNAPSHOT' || file.startsWith(root) ? pinned : readFileSync(file),
      mkdtempSync: (prefix: string) => { const directory = mkdtempSync(prefix); directories.push(directory); return directory },
      codingSha256, safePipeError: (error: unknown) => { errors.push(String(error)); return safePipeError(error) }, TRIAL_MODELS, ExecutorSingleStepBridge,
      createApprovedCandidateAuthority: (options: Parameters<typeof createApprovedCandidateAuthority>[0]) => {
        const authority = createApprovedCandidateAuthority(options)
        return { ...authority, bind: (approval: Parameters<typeof authority.bind>[0], binding: Parameters<typeof authority.bind>[1]) => authority.bind(approval,
          mode === 'bad-scope' ? { ...binding, hostRequest: { ...binding.hostRequest, scope: { ...binding.hostRequest.scope,
            command: { ...binding.hostRequest.scope.command, timeoutMs: 1 } } } } : binding) }
      },
      getSingleStepCodingEvidence, codingFinalPending, createPublicKey, createControlledCodingV2Completion,
      generateTrialCandidate: async (...args: Parameters<typeof generateTrialCandidate>) => {
        const candidate = await generateTrialCandidate(...args)
        return mode === 'bad-candidate' ? { ...candidate, sha256: '0'.repeat(64) } : candidate
      },
      startAuthenticatedWindowsPipe: async () => ({ securityDescriptor: 'OFFLINE_NO_PIPE_CREATED', close: () => {
        calls.close++; brokerClosedAfterDisposal = disposalSettled
      } }),
      createTrialProviders: (options: Parameters<typeof createTrialProviders>[0]) => {
        if (mode === 'async-dispose-rejection') return { dispose: async () => {
          await Promise.resolve(); disposalSettled = true; throw new Error('OFFLINE_ASYNC_DISPOSE_REJECTION')
        } }
        const providers = createTrialProviders(mode === 'configuration-failure'
          ? { ...options, configuration: { ...options.configuration, EXECUTOR: { ...options.configuration.EXECUTOR, credentialRef: 'env:T2_TEST_ONLY_FAKE' } } }
          : options)
        providerInstances.push(providers)
        return providers
      },
      setupCodingFixture: async (options: Parameters<typeof setupCodingFixture>[0]) => setupCodingFixture({ ...options,
        preserveWorkspace: false, registerCleanup: cleanup => options!.registerCleanup!(async () => { calls.cleanup++; await cleanup() }) }),
      createTrustedCandidateExecution: (options: Parameters<typeof createTrustedCandidateExecution>[0]) => createTrustedCandidateExecution({ ...options,
        launch: async (dispatch, signal) => {
          calls.launch++
          const launched = await options.launch(dispatch, signal)
          return { ...launched, process: { ...launched.process, start: async () => { calls.start++; throw new Error('OFFLINE_START_FORBIDDEN') } } }
        } }),
    })
  } finally {
    if (previousGuard === undefined) delete process.env.MINICODE_P0_B_TEST_GUARD
    else process.env.MINICODE_P0_B_TEST_GUARD = previousGuard
    for (const directory of directories) {
      assert.equal(path.dirname(directory), os.tmpdir())
      assert.ok(path.basename(directory).startsWith('minicode-t2-' + runId + '-'))
      rmSync(directory, { recursive: true, force: true })
    }
  }
  calls.dispose = providerInstances.filter(providers => providers.snapshot().closed).length
  return { frames, calls, errors, contractChecks, brokerClosedAfterDisposal, exitCode: fakeProcess.exitCode }
}

test('actual fixed Host application reaches launch with approval, scope and lease; OS launch failure releases resources', async () => {
  const result = await dispatchPreflight('launch-failure')
  const launch = result.frames.find(frame => frame.kind === 'LAUNCH')
  assert.ok(launch, JSON.stringify({ frames: result.frames, errors: result.errors }))
  assert.ok(result.frames.find(frame => frame.kind === 'CANDIDATE_APPROVED'))
  assert.equal(result.calls.launch, 1)
  assert.equal(result.calls.start, 0)
  assert.equal(launch.dispatch.binding.runId, '3c826f7984244ba4adc084075be75005')
  assert.equal(launch.dispatch.binding.attemptId, 't2-rerun-v2-3c826f7984244ba4adc084075be75005-B')
  assert.equal(launch.dispatch.command, process.execPath)
  assert.equal(launch.dispatch.timeoutMs, launch.scope.command.timeoutMs)
  assert.deepEqual(launch.dispatch.args.slice(0, 2), ['--input-type=module', '--eval'])
  assert.equal(launch.dispatch.args[2].includes('T2_FIXED_CANDIDATE_PASS'), true)
  assert.equal(codingSha256(JSON.parse(launch.dispatch.environment.MINICODE_CODING_FILES)['input/calculator.mjs']), launch.candidateSha256)
  assert.ok(launch.authorizationId)
  assert.equal(result.contractChecks.length, 5)
  for (const [index, check] of result.contractChecks.entries()) {
    assert.ifError(check.error)
    if (index === 0) assert.equal(check.status, 0, check.stderr)
    else { assert.notEqual(check.status, 0); assert.match(check.stderr, /FIXED_DISPATCH_REJECTED/) }
  }
  assert.equal(result.calls.close, 1)
  assert.equal(result.calls.dispose, 1)
  assert.equal(result.calls.cleanup, 1)
  assert.equal(result.exitCode, 1)
  assert.equal(result.frames.some(frame => frame.kind === 'HOST_DONE'), false)
})

test('actual Host rejects altered candidate before dispatch and releases all acquired resources', async () => {
  const result = await dispatchPreflight('bad-candidate')
  assert.equal(result.calls.launch, 0)
  assert.equal(result.calls.close, 1)
  assert.equal(result.calls.dispose, 1)
  assert.equal(result.calls.cleanup, 1)
  assert.equal(result.exitCode, 1)
})

test('actual adapter rejects simulated observation before START and confirms cleanup', async () => {
  const result = await dispatchPreflight('bad-observation')
  assert.equal(result.calls.launch, 1)
  assert.equal(result.calls.start, 0)
  assert.ok(result.frames.find(frame => frame.kind === 'CLEANUP'))
  assert.equal(result.calls.close, 1)
  assert.equal(result.exitCode, 1)
})

test('configuration rejection preserves original safe code and closes READY broker before fixture', async () => {
  const result = await dispatchPreflight('configuration-failure')
  assert.equal(result.calls.launch, 0)
  assert.equal(result.calls.cleanup, 0)
  assert.equal(result.calls.close, 1)
  assert.equal(result.frames.find(frame => frame.kind === 'HOST_FAILED')?.code, 'TRIAL_CONFIGURATION_REJECTED')
})

test('real approval authority refuses a mismatched Host command scope before launch', async () => {
  const result = await dispatchPreflight('bad-scope')
  assert.equal(result.calls.launch, 0)
  assert.equal(result.calls.cleanup, 1)
  assert.equal(result.calls.close, 1)
  assert.equal(result.exitCode, 1)
  assert.ok(result.errors.some(error => /APPROVED_APPLICATION_SCOPE_MISMATCH/.test(error)))
})

test('asynchronous disposal rejection settles before Broker closure without escaping Host failure handling', async () => {
  const result = await dispatchPreflight('async-dispose-rejection')
  assert.equal(result.calls.launch, 0)
  assert.equal(result.calls.close, 1)
  assert.equal(result.brokerClosedAfterDisposal, true)
  assert.ok(result.errors.some(error => /OFFLINE_ASYNC_DISPOSE_REJECTION/.test(error)))
  assert.equal(result.exitCode, 1)
})

test('short-name Temp uses the real Host canonical setup and reaches launch without weakening dispatch validation', async () => {
  const previousTemp = process.env.TEMP, previousTmp = process.env.TMP
  const originalTemp = os.tmpdir()
  const directory = mkdtempSync(path.join(originalTemp, 'minicode-run5-short-temp-'))
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const script = `$ErrorActionPreference='Stop';$fso=New-Object -ComObject Scripting.FileSystemObject;$fso.GetFolder(${quote(directory)}).ShortPath`
  try {
    const alias = spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8', windowsHide: true, timeout: 10000, env: supervisorEnvironment,
    })
    assert.ifError(alias.error)
    assert.equal(alias.status, 0, alias.stderr)
    const short = alias.stdout.trim()
    assert.notEqual(short, realpathSync.native(directory), 'ACTUAL_SHORT_ALIAS_REQUIRED_FOR_THIS_REGRESSION')
    assert.equal(realpathSync(short), short)
    assert.equal(realpathSync.native(short), realpathSync.native(directory))
    process.env.TEMP = short
    process.env.TMP = short
    const result = await dispatchPreflight('launch-failure')
    const launch = result.frames.find(frame => frame.kind === 'LAUNCH')
    assert.ok(launch, JSON.stringify(result.errors))
    assert.ok(launch.dispatch.workingDirectory.startsWith(realpathSync.native(directory) + path.sep))
    assert.equal(result.calls.launch, 1)
    assert.equal(result.calls.start, 0)
    assert.equal(result.calls.close, 1)
    assert.equal(result.calls.dispose, 1)
    assert.equal(result.calls.cleanup, 1)
    assert.equal(result.contractChecks[0].status, 0, result.contractChecks[0].stderr)
    for (const check of result.contractChecks.slice(1)) assert.notEqual(check.status, 0)
  } finally {
    if (previousTemp === undefined) delete process.env.TEMP
    else process.env.TEMP = previousTemp
    if (previousTmp === undefined) delete process.env.TMP
    else process.env.TMP = previousTmp
    assert.equal(path.dirname(directory), originalTemp)
    assert.ok(path.basename(directory).startsWith('minicode-run5-short-temp-'))
    rmSync(directory, { recursive: true, force: true })
  }
})

test('workspace path rejection telemetry preserves only enumerated safe codes', () => {
  for (const code of ['CODING_V2_ISOLATED_WORKSPACE_REQUIRED', 'CODING_ISOLATED_TEMP_WORKSPACE_REQUIRED',
    'CODING_V2_PATH_REDIRECTED', 'CODING_V2_WINDOWS_REPARSE_BOUNDARY_REJECTED']) {
    assert.equal(safePipeError(new Error(code)).errorCode, code)
    assert.equal(safePipeError(new Error(code + ':PRIVATE_VALUE')).errorCode, 'REDACTED_ERROR_CODE')
  }
})

test('Host refuses an original reparse boundary before canonicalizing the new workspace parent', () => {
  const start = source.indexOf('const createdWorkspaceParent = mkdtempSync(')
  const end = source.indexOf('const app:', start)
  assert.ok(start > 0 && end > start)
  const snippet = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let canonicalCalls = 0
  assert.throws(() => runInNewContext(snippet, {
    path, os, runId: 'OFFLINE_PATH_CONTRACT', mkdtempSync: () => 'OFFLINE_NO_OBJECT',
    assertCodingReparseBoundary: () => { throw new Error('CODING_V2_WINDOWS_REPARSE_BOUNDARY_REJECTED') },
    realpathSync: { native: () => { canonicalCalls++; return 'UNEXPECTED_CANONICALIZATION' } },
  }), /CODING_V2_WINDOWS_REPARSE_BOUNDARY_REJECTED/)
  assert.equal(canonicalCalls, 0)
})
