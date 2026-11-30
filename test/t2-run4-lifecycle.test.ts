import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { createTrialProviders, TRIAL_MODELS } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { safePipeError } from '../src/multi-agent/windows-pipe-telemetry.js'

const sourceHost = readFileSync(new URL('../scripts/t2-trusted-execution-host.ts', import.meta.url), 'utf8')
const sourceSupervisor = readFileSync(new URL('../scripts/t2-trusted-execution-supervisor.ps1', import.meta.url), 'utf8')
const frozenRoot = 'C:/Program Files/MiniCodeT2CandidateTest-V2/versions/recovery-ba073955201445c294dbeb81cccb6fb2/code'
const frozenHost = readFileSync(frozenRoot + '/src/multi-agent/t2-host.mjs', 'utf8')
const frozenSupervisor = readFileSync(frozenRoot + '/scripts/t2-trusted-execution-supervisor.ps1', 'utf8')
const hash = (content: string) => createHash('sha256').update(content).digest('hex')

function providerInitialization(source: string) {
  const providerStart = Math.max(source.lastIndexOf('const providers = createTrialProviders('), source.lastIndexOf('const preparedProviders = createTrialProviders('))
  const start = source.lastIndexOf('const initial', providerStart)
  const end = source.indexOf('let authority', start)
  assert.ok(start >= 0 && end > start)
  const snippet = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let calls = 0
  let reads = 0
  const manifest = JSON.parse(readFileSync(frozenRoot + '/assets.json', 'utf8'))
  const providers = runInNewContext('const manifest=JSON.parse(manifestJson);\n' + snippet + (source.includes('const preparedProviders = createTrialProviders(') ? '\npreparedProviders' : '\nproviders'), {
    createTrialProviders: (options: Parameters<typeof createTrialProviders>[0]) => createTrialProviders({ ...options,
      transports: { SUPERVISOR: async () => { calls++; throw new Error('NO_TRANSPORT_ALLOWED') },
        EXECUTOR: async () => { calls++; throw new Error('NO_TRANSPORT_ALLOWED') } },
      readCredential: () => { reads++; throw new Error('NO_CREDENTIAL_ALLOWED') },
    }),
    TRIAL_MODELS, structuredClone, URL, Response, assert, assert3: assert, codingSha256: hash,
    manifestJson: JSON.stringify(manifest), process: { execPath: manifest.command.program }, runId: manifest.runId,
  }) as ReturnType<typeof createTrialProviders>
  assert.equal(calls, 0)
  assert.equal(reads, 0)
  return providers
}

test('frozen Run4 provider assembly deterministically rejects before requests or credentials', () => {
  assert.equal(hash(frozenHost), 'c9b0fd81ec08a79ccc506059d650d3f6110a4adacb9c3f9da1b56f9aa9ef82f4')
  assert.throws(() => providerInitialization(frozenHost), /TRIAL_CONFIGURATION_REJECTED/)
})

function failedFrame(supervisor: string, frame: Record<string, unknown>) {
  const handler = supervisor.slice(supervisor.indexOf("'HOST_FAILED' {"), supervisor.indexOf("default { throw 'HOST_OPERATION_REJECTED'"))
  assert.ok(handler.startsWith("'HOST_FAILED' {"))
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
  const code = `Set-StrictMode -Version Latest;$ErrorActionPreference='Stop';$done=$false;` +
    `$message=${quote(JSON.stringify(frame))}|ConvertFrom-Json;function Record($value){$value|ConvertTo-Json -Compress};` +
    `switch($message.kind){${handler}};if(-not $done){throw 'NOT_DONE'}`
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  return spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
}

test('frozen Supervisor masks bootstrap HOST_FAILED without workspace under actual WinPS StrictMode', () => {
  const result = failedFrame(frozenSupervisor, { kind: 'HOST_FAILED', code: 'REDACTED_ERROR_CODE', phase: 'BOOTSTRAP_BROKER_OR_FINALIZATION' })
  assert.ifError(result.error)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /workspace/)
})

test('fixed provider configuration keeps role auth contract without transport or credential access', () => {
  const providers = providerInitialization(sourceHost)
  providers.dispose()
})

test('Supervisor accepts optional workspace without losing the original failure code', () => {
  for (const workspace of [undefined, '', 'OFFLINE_WORKSPACE']) {
    const frame = { kind: 'HOST_FAILED', code: 'TRIAL_CONFIGURATION_REJECTED', ...(workspace === undefined ? {} : { workspace }) }
    const result = failedFrame(sourceSupervisor, frame)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    const recorded = JSON.parse(result.stdout)
    assert.equal(recorded.code, frame.code)
    assert.equal(recorded.workspace, workspace ?? '')
  }
  const invalid = failedFrame(sourceSupervisor, { kind: 'HOST_FAILED', code: 'REDACTED_ERROR_CODE', workspace: {} })
  assert.notEqual(invalid.status, 0)
  assert.match(invalid.stderr, /HOST_FAILED_FRAME_REJECTED/)
})

async function lifecycle(options: { providerFails?: boolean; cleanupFails?: boolean; disposeFails?: boolean; cancelBootstrap?: boolean; delayedBrokerClose?: boolean }) {
  const tree = ts.createSourceFile('host.ts', sourceHost, ts.ScriptTarget.Latest, true)
  const importEnd = tree.statements.filter(ts.isImportDeclaration).at(-1)!.end
  let isolated = sourceHost.slice(importEnd)
  assert.equal(isolated.split('fileURLToPath(import.meta.url)').length, 2)
  isolated = isolated.replace('fileURLToPath(import.meta.url)', '"HOST_SNAPSHOT"')
  const compiled = ts.transpileModule(isolated, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const pinned = 'PINNED_HOST_BYTES'
  const program = path.win32.join('C:\\Program Files\\MiniCodeT2CandidateTest-V2\\versions\\rerun-v2-3c826f7984244ba4adc084075be75005', 'code/node.exe')
  const manifest = { taskId: 'MINICODE_MAINLINE_T2_TRUSTED_EXECUTION_V1', runId: '3c826f7984244ba4adc084075be75005',
    versionRoot: path.win32.dirname(path.win32.dirname(program)),
    attempts: { A: 't2-rerun-v2-3c826f7984244ba4adc084075be75005-A', B: 't2-rerun-v2-3c826f7984244ba4adc084075be75005-B' },
    files: [{ path: 'src/multi-agent/t2-host.mjs', length: pinned.length, sha256: hash(pinned) }],
    candidateSha256: hash('export function add(a, b) { return a + b }\n'),
    command: { program, args: ['check.mjs'], cwd: '.', timeoutMs: 15000, maxOutputBytes: 8192 },
    budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0, maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 } }
  const lines = new EventEmitter()
  const calls = { brokerOpened: 0, brokerClosed: 0, providerDisposed: 0, linesClosed: 0, paused: 0, cleanup: 0, fixture: 0, brokerTerminated: 0, prematureRelease: 0 }
  let resolveTermination!: () => void
  const terminated = new Promise<void>(resolve => { resolveTermination = resolve })
  const frames: Record<string, any>[] = []
  const stdin = { pause: () => { calls.paused++ } }
  const fakeProcess = { pid: 1, execPath: program, stdin, exitCode: 0, stderr: { write: () => undefined }, stdout: { write: (line: string) => {
    const frame = JSON.parse(line.slice('T2CONTROL\t'.length))
    frames.push(frame)
    if (frame.kind === 'HOST_BOOTSTRAP') queueMicrotask(() => lines.emit('line', JSON.stringify(options.cancelBootstrap
      ? { kind: 'ERROR', stage: 'OFFLINE_CANCEL', code: 'CANCELLED' }
      : { executionId: 'bootstrap', kind: 'INIT', value: { controllerSid: 'S-1-5-21-4275230604-61085315-700931950-1035' } })))
  } } }
  await runInNewContext('(async () => {' + compiled + '\n})()', {
    assert, Error, path: path.win32, os: { tmpdir: () => 'OFFLINE_TEMP' }, process: fakeProcess,
    createInterface: () => Object.assign(lines, { close: () => { calls.linesClosed++; if (options.delayedBrokerClose && !calls.brokerTerminated) calls.prematureRelease++ } }),
    readFileSync: (file: string) => file.endsWith('assets.json') ? JSON.stringify(manifest) : pinned,
    codingSha256: hash, safePipeError, TRIAL_MODELS, Response,
    startAuthenticatedWindowsPipe: async () => { calls.brokerOpened++; return { securityDescriptor: 'OFFLINE_NOT_OS_PROOF', terminated,
      close: () => { calls.brokerClosed++; setTimeout(() => { calls.brokerTerminated++; resolveTermination() }, options.delayedBrokerClose ? 20 : 0) } } },
    createTrialProviders: () => {
      if (options.providerFails) throw new Error('TRIAL_CONFIGURATION_REJECTED')
      return { dispose: () => { calls.providerDisposed++; if (options.disposeFails) throw new Error('OFFLINE_DISPOSE_FAILURE') } }
    },
    mkdtempSync: () => 'OFFLINE_NO_DIRECTORY_CREATED',
    realpathSync: { native: (value: string) => value },
    assertCodingReparseBoundary: () => undefined,
    setupCodingFixture: async (input: { registerCleanup: (callback: () => Promise<void>) => void }) => {
      calls.fixture++
      input.registerCleanup(async () => { calls.cleanup++; if (options.cleanupFails) throw new Error('OFFLINE_CLEANUP_FAILURE') })
      throw new Error('OFFLINE_FIXTURE_STOP_BEFORE_APPROVAL')
    },
  })
  return { calls, frames, exitCode: fakeProcess.exitCode }
}

test('provider failure after READY closes acquired broker and preserves original code', async () => {
  const result = await lifecycle({ providerFails: true })
  assert.equal(result.calls.brokerOpened, 1)
  assert.equal(result.calls.brokerClosed, 1)
  assert.equal(result.calls.fixture, 0)
  assert.equal(result.exitCode, 1)
  const failed = result.frames.find(frame => frame.kind === 'HOST_FAILED')!
  assert.equal(failed.code, 'TRIAL_CONFIGURATION_REJECTED')
  assert.equal(failed.workspace, '')
  assert.equal(result.calls.linesClosed, 1)
})

test('Host waits for acquired broker termination before releasing control input', async () => {
  const result = await lifecycle({ providerFails: true, delayedBrokerClose: true })
  assert.equal(result.calls.brokerTerminated, 1)
  assert.equal(result.calls.prematureRelease, 0)
  assert.equal(result.frames.find(frame => frame.kind === 'HOST_FAILED')?.code, 'TRIAL_CONFIGURATION_REJECTED')
})

test('setup and finalization failures cannot skip broker and stdin release', async () => {
  for (const options of [{}, { cleanupFails: true }, { disposeFails: true }]) {
    const result = await lifecycle(options)
    assert.equal(result.calls.fixture, 1)
    assert.equal(result.calls.cleanup, 1)
    assert.equal(result.calls.providerDisposed, 1)
    assert.equal(result.calls.brokerClosed, 1)
    assert.ok(result.calls.linesClosed >= 1)
    assert.ok(result.calls.paused >= 1)
    assert.equal(result.exitCode, 1)
  }
})

test('bootstrap cancellation closes input without acquiring broker or entering fixture', async () => {
  const result = await lifecycle({ cancelBootstrap: true })
  assert.equal(result.calls.brokerOpened, 0)
  assert.equal(result.calls.fixture, 0)
  assert.equal(result.calls.linesClosed, 1)
  assert.equal(result.exitCode, 1)
})
