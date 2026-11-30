import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createPublicKey, randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { createCheckpointDecision } from '../src/runtime/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectIndependentCodingSnapshotV1, type IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import { authenticatedWindowsPipeClient, startAuthenticatedWindowsPipe } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import { currentWindowsSid } from '../src/multi-agent/windows-coding-v2-ipc.js'
import { createWindowsValidatorDeliveryGate, createWindowsValidatorSession } from '../src/multi-agent/windows-independent-validator-session.js'
import { safePipeError, type PipeDiagnosticEvent, type PipeTelemetry } from '../src/multi-agent/windows-pipe-telemetry.js'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'

process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const secret = 'SYNTHETIC_SECRET_NEVER_LOG_THIS'

it('read-only snapshot subprocess: different Node path deterministically rejects; aligned path accepts without relaxing V2', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-node-path with spaces-'))
  const app = await setupCodingFixture({ workspaceParent: directory, codingV2: { sourceFile: 'src/calculator.ts',
    initial: 'export function add(left: number, right: number): number { return left - right }\n',
    fixed: 'export function add(left: number, right: number): number { return left + right }\n',
    runner: "import assert from 'node:assert/strict'; const files=JSON.parse(process.env.MINICODE_CODING_FILES); const add=new Function(files['src/calculator.ts'].replaceAll(': number','').replace('export ','')+';return add')(); assert.equal(add(2,3),5)\n" } })
  t.after(async () => { await app.dispose(); assert.equal(path.dirname(directory), os.tmpdir()); await rm(directory, { recursive: true, force: true }) })
  assert.ok(app.v2Host && app.v2Authorization)
  const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
    domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
    planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
    approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  createControlledCodingV2Completion({ coordinator: app.coordinator, request: app.base, checkpointControl: app.control,
    validator: { request: app.v2Host.request, authorization: app.v2Authorization.signed,
      reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
      binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
      integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState } })
  const pending = (await codingFinalPending(app)).pending!
  const snapshot: IndependentCodingSnapshot = { request: app.v2Host.request, authorization: app.v2Authorization.signed,
    reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKeySpki: app.v2Authorization.publicKeySpki,
    binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
    policy: app.policy, hostState: app.v2Host.readState(), artifacts: getSingleStepCodingEvidence(pending.result, app.domain) }
  const copiedNode = path.join(directory, 'node.exe')
  await copyFile(process.execPath, copiedNode)
  const code = `import {readFileSync} from 'node:fs';
    import {inspectIndependentCodingSnapshotV1} from ${JSON.stringify(new URL('../src/multi-agent/independent-coding-validator-v1.ts', import.meta.url).href)};
    import {safePipeError} from ${JSON.stringify(new URL('../src/multi-agent/windows-pipe-telemetry.ts', import.meta.url).href)};
    const result=await inspectIndependentCodingSnapshotV1(JSON.parse(readFileSync(0,'utf8')));
    console.log(JSON.stringify({acceptance:result.acceptance,diagnostic:safePipeError(new Error(result.reason))}));`
  const inspect = (executable: string) => JSON.parse(execFileSync(executable,
    ['--import', new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href, '--input-type=module', '--eval', code],
    { input: JSON.stringify(snapshot), encoding: 'utf8', timeout: 15000, windowsHide: true }))
  const rejected = inspect(copiedNode)
  assert.equal(rejected.acceptance, 'VALIDATOR_REJECTED')
  assert.equal(rejected.diagnostic.errorCode, 'CODING_V2_SCOPE_INCONSISTENT')
  assert.equal(inspect(process.execPath).acceptance, 'VALIDATOR_ACCEPTED')
  const validation = await inspectIndependentCodingSnapshotV1(snapshot)
  assert.equal(validation.acceptance, 'VALIDATOR_ACCEPTED', validation.reason)
  for (const field of ['taskId', 'runId', 'requestId', 'planDigest', 'evidenceDigest', 'snapshotDigest']) {
    const session = createWindowsValidatorSession(snapshot, 'OFFLINE_OS_PEER')
    const packet = session.request('OFFLINE_OS_PEER')
    assert.throws(() => session.consume('OFFLINE_OS_PEER', { binding: { ...packet.binding, [field]: 'wrong' }, validation }), /BINDING/)
  }
  const invalid = createWindowsValidatorSession(snapshot, 'OFFLINE_OS_PEER')
  assert.throws(() => invalid.consume('OFFLINE_OS_PEER', { binding: invalid.request('OFFLINE_OS_PEER').binding, validation: { accepted: true } }), /RESULT_REJECTED/)
})

it('delivery gate waits for successful Worker exit, preserves first failure, and never accepts missing/failed delivery', async t => {
  const gate = createWindowsValidatorDeliveryGate()
  let finished = false
  void gate.completed.then(() => { finished = true })
  gate.resultConsumed()
  await Promise.resolve()
  assert.equal(finished, false)
  gate.workerExited(0)
  await gate.completed
  assert.equal(finished, true)
  for (const scenario of ['no-result', 'nonzero', 'missing-exit', 'disconnect', 'dispatch-first']) {
    await t.test(scenario, async () => {
      const denied = createWindowsValidatorDeliveryGate()
      if (scenario !== 'no-result') denied.resultConsumed()
      if (scenario === 'disconnect' || scenario === 'dispatch-first') denied.fail(new Error('FIRST_FAILURE'))
      denied.workerExited(scenario === 'nonzero' ? 1 : scenario === 'missing-exit' ? null : 0)
      denied.resultConsumed()
      denied.workerExited(0)
      await assert.rejects(denied.completed, scenario === 'disconnect' || scenario === 'dispatch-first' ? /FIRST_FAILURE/ : /EXITED_WITHOUT_RESULT/)
    })
  }
})

it('offline same-SID integration: real Worker and Pipe deliver ACK before Completion/Checkpoint/Coordinator finish', async t => {
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/calculator.ts',
    initial: 'export function add(left: number, right: number): number { return left - right }\n',
    fixed: 'export function add(left: number, right: number): number { return left + right }\n',
    runner: "import assert from 'node:assert/strict'; const files=JSON.parse(process.env.MINICODE_CODING_FILES); const add=new Function(files['src/calculator.ts'].replaceAll(': number','').replace('export ','')+';return add')(); assert.equal(add(2,3),5)\n" } })
  t.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
    domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
    planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
    approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  const validator = { request: app.v2Host.request, authorization: app.v2Authorization.signed,
    reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
    binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
    integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState }
  const completion = createControlledCodingV2Completion({ coordinator: app.coordinator, request: app.base,
    checkpointControl: app.control, validator, independentProcessGate: async artifacts => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-worker-integration-'))
      const snapshot: IndependentCodingSnapshot = { request: validator.request, authorization: validator.authorization,
        reviewerKeyId: validator.reviewerKeyId, reviewerPublicKeySpki: app.v2Authorization!.publicKeySpki,
        binding, testBinding: validator.testBinding, policy: app.policy, hostState: validator.readState(), artifacts }
      const snapshotPath = path.join(directory, 'snapshot.json')
      await writeFile(snapshotPath, JSON.stringify(snapshot), { flag: 'wx' })
      const sid = currentWindowsSid(), principals = { reviewerSid: sid, executorSid: sid }
      const session = createWindowsValidatorSession(snapshot, sid), delivery = createWindowsValidatorDeliveryGate()
      const pipe = '\\\\.\\pipe\\minicode-worker-roundtrip-' + randomUUID()
      const server = await startAuthenticatedWindowsPipe(pipe, principals, async (body, actualSid) => {
        const message = JSON.parse(body)
        if (message.operation === 'REQUEST') return JSON.stringify(session.request(actualSid))
        session.consume(actualSid, message)
        delivery.resultConsumed()
        return JSON.stringify({ status: 'CONSUMED' })
      }, error => { session.fail(); delivery.fail(error ?? new Error('IPC_LOST')) })
      const child = spawn(process.execPath, ['--import', new URL('./coding-v2-network-guard.mjs', import.meta.url).href,
        '--import', new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url).href,
        fileURLToPath(new URL('../scripts/windows-independent-validator-worker.ts', import.meta.url)),
        pipe, sid, sid, snapshotPath, 'positive', binding.taskId, binding.runId, session.binding.requestId], { windowsHide: true })
      let stdout = '', stderr = ''
      child.stdout.on('data', data => { stdout += data.toString() })
      child.stderr.on('data', data => { stderr += data.toString() })
      child.on('error', error => delivery.fail(error))
      const closed = new Promise<void>(resolve => child.once('close', code => { delivery.workerExited(code); resolve() }))
      child.stdin.on('error', error => delivery.fail(error))
      child.stdin.end('START_AUTHENTICATED_VALIDATOR\n')
      const timer = setTimeout(() => delivery.fail(new Error('OFFLINE_WORKER_TIMEOUT')), 15000)
      try {
        await delivery.completed
        assert.equal(child.exitCode, 0, stderr)
        assert.match(stdout, /VALIDATOR_WORKER_COMPLETED/)
        assert.ok(!stderr.includes(secret))
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null) child.kill()
        await closed
        server.close()
        assert.equal(path.dirname(directory), os.tmpdir())
        await rm(directory, { recursive: true, force: true })
      }
    } })
  const pending = (await codingFinalPending(app)).pending!
  const decisionRef = 'offline-pipe-final'
  const checkpointBinding = app.control.binding({ ...app.base, result: pending.result, checkpointId: pending.checkpointId })
  app.records.set(decisionRef, { binding: checkpointBinding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
    issuedAt: app.now, expiresAt: new Date(Date.parse(app.now) + 60000).toISOString(),
    decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
      validation_id: checkpointBinding.validationId, decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
      reason_code: 'OFFLINE_PIPE_GATE', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(checkpointBinding)}` }) })
  const result = await completion.complete(decisionRef)
  assert.equal(result.status, 'TASK_COMPLETED', JSON.stringify(result))
  assert.equal(result.approval?.checkpoint, 'CHECKPOINT_APPROVED')
  assert.equal(app.domain.status, 'COMPLETED')
  assert.equal(app.coordinator.readCurrent().status, 'completed')
})

for (const scenario of ['normal', 'server-close-after-request', 'result-close-before-write', 'dispatch-sync-throw', 'malformed-response']) {
  it('actual local native Pipe (current SID, not isolation E2E): ' + scenario, async () => {
    const sid = currentWindowsSid(), principals = { reviewerSid: sid, executorSid: sid }
    const pipe = '\\\\.\\pipe\\minicode-preventive-' + randomUUID()
    const events: PipeDiagnosticEvent[] = []
    const telemetry: PipeTelemetry = { context: { taskId: randomUUID(), runId: randomUUID(), requestId: randomUUID() }, emit: event => { events.push(event) } }
    let closeServer = () => undefined as void
    let firstFailure: Error | undefined
    let calls = 0
    const server = await startAuthenticatedWindowsPipe(pipe, principals, body => {
      calls++
      if (scenario === 'dispatch-sync-throw') throw new Error('WINDOWS_VALIDATOR_RESULT_REJECTED')
      if (scenario === 'server-close-after-request' || scenario === 'result-close-before-write' && JSON.parse(body).operation === 'RESULT') {
        setImmediate(closeServer); return new Promise<string>(() => undefined)
      }
      return Promise.resolve(scenario === 'malformed-response' ? '{' : JSON.stringify({ operation: JSON.parse(body).operation, text: '读写'.repeat(12000) }))
    }, error => { firstFailure ??= error }, telemetry)
    closeServer = server.close
    try {
      const exchange = async (operation: string) => JSON.parse(await authenticatedWindowsPipeClient(pipe, principals, JSON.stringify({ operation }), false, telemetry))
      if (scenario === 'normal') {
        for (const operation of ['REQUEST', 'RESULT']) {
          const response = await exchange(operation)
          assert.equal(response.operation, operation)
          assert.equal(response.text, '读写'.repeat(12000))
        }
        assert.equal(calls, 2)
        assert.equal(firstFailure, undefined)
      } else {
        if (scenario === 'result-close-before-write') assert.equal((await exchange('REQUEST')).operation, 'REQUEST')
        await assert.rejects(() => exchange(scenario === 'server-close-after-request' ? 'REQUEST' : 'RESULT'), scenario === 'malformed-response' ? SyntaxError : /PIPE_NATIVE_CLIENT_REJECTED/)
        assert.equal(calls, scenario === 'result-close-before-write' ? 2 : 1)
        if (scenario === 'dispatch-sync-throw') assert.equal(firstFailure?.message, 'WINDOWS_VALIDATOR_RESULT_REJECTED')
        if (scenario !== 'malformed-response') assert.ok(events.some(event => event.errorType === 'System.IO.EndOfStreamException'))
      }
      assert.ok(!JSON.stringify(events).includes(secret))
    } finally { server.close() }
  })
}

it('PowerShell AST and isolated diagnostic functions: path gate, failed start, two nonzero exits and safe Win32 detail', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-process-check-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('../scripts/run-windows-independent-validator-e2e.ps1', import.meta.url))
  const command = `$ErrorActionPreference='Stop';$data=[Console]::In.ReadToEnd()|ConvertFrom-Json;$tokens=$null;$errors=$null;
    $ast=[Management.Automation.Language.Parser]::ParseFile($data.script,[ref]$tokens,[ref]$errors);if($errors.Count){throw 'SYNTAX'};
    foreach($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in @('Get-SafeLaunchError','Save-ChildObservation')},$true)){. ([scriptblock]::Create($definition.Extent.Text))};
    $source=$ast.Extent.Text;if(-not $source.Contains('$info.FileName = $pins.workerNodePath')){throw 'NODE_ALIGNMENT_MISSING'};
    $gate=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Extent.Text.StartsWith('if ($pins.nodePath -cne $pins.workerNodePath)')},$true);
    $pins=@{nodePath='host-node';workerNodePath='worker-node'};try{. ([scriptblock]::Create($gate.Extent.Text));throw 'GATE_ACCEPTED'}catch{if($_.Exception.Message -ne 'CONTROLLER_WORKER_NODE_PATH_MISMATCH'){throw}};
    $binding=@{taskId='offline-task';runId='offline-run';requestId='offline-request'};
    $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName=Join-Path $data.directory 'missing.exe';$info.UseShellExecute=$false;$info.CreateNoWindow=$true;
    try{[Diagnostics.Process]::Start($info)|Out-Null;throw 'UNEXPECTED_START'}catch{Get-SafeLaunchError $_.Exception|ConvertTo-Json|Set-Content (Join-Path $data.directory 'failed-start.json')};
    Save-ChildObservation $null 'worker' $data.directory 'START_FAILED' $binding;
    foreach($role in @('controller','worker')){$info.FileName=(Get-Process -Id $PID).Path;$info.ArgumentList.Clear();foreach($value in @('-NoProfile','-NonInteractive','-Command','exit 7')){$info.ArgumentList.Add($value)};$child=[Diagnostics.Process]::Start($info);$child.WaitForExit();Save-ChildObservation $child $role $data.directory 'EXIT' $binding;$child.Dispose()};`
  execFileSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { input: JSON.stringify({ directory, script }), encoding: 'utf8', windowsHide: true, timeout: 20000 })
  const failed = JSON.parse(await readFile(path.join(directory, 'failed-start.json'), 'utf8'))
  assert.equal(failed.nativeCode, 2)
  assert.equal(failed.failureCode, 'PROCESS_LAUNCH_OR_IO_FAILED')
  const notStarted = JSON.parse(await readFile(path.join(directory, 'worker-process-START_FAILED.json'), 'utf8'))
  assert.equal(notStarted.started, false)
  assert.equal(notStarted.exitCode, null)
  for (const role of ['controller', 'worker']) {
    const observation = JSON.parse(await readFile(path.join(directory, role + '-process-EXIT.json'), 'utf8'))
    assert.equal(observation.exitCode, 7)
    assert.ok(observation.pid > 0)
  }
  assert.equal(safePipeError(new Error(JSON.stringify([{ code: 'custom', message: 'CODING_V2_SCOPE_INCONSISTENT', payload: secret }]))).errorCode, 'CODING_V2_SCOPE_INCONSISTENT')
  assert.ok(!JSON.stringify(failed).includes(secret))
})
